// Nightly sms.db check over USB.
//
// Once a day (config.smsSyncHour, default 03:00 local) every connected,
// unpaused phone runs `pmd backup2 backup --only sms`, finds the backed-up
// sms.db via Manifest.db, copies it (SQLite needs a writable dir for WAL/shm)
// into a temp directory, queries the copy and POSTs the messages to LeadFinder.
// LeadFinder compares them with its own tables and reports what is missing.
// One check at a time across all phones; a phone that is being re-signed is
// waited for. Logs carry counts only — never message text or phone numbers.

import { copyFile, mkdir, mkdtemp, readFile, rename, rm, writeFile } from "node:fs/promises";
import path from "node:path";

import { decodeAttributedBody } from "./attributed-body.mjs";
import { postJson } from "./leadfinder.mjs";
import { isResigning } from "./resign.mjs";
import { hubHome, hubPaths, phoneState } from "./state.mjs";

const DAY_MS = 24 * 60 * 60_000;
const BACKUP_TIMEOUT_MS = 3 * 60 * 60_000;
const MANIFEST_TIMEOUT_MS = 60_000;
const QUERY_TIMEOUT_MS = 5 * 60_000;
const POST_TIMEOUT_MS = 120_000;
const POST_RETRIES = 3;
const POST_RETRY_DELAY_MS = 60_000;
const STARTUP_CATCHUP_DELAY_MS = 5 * 60_000;
const STALE_MS = 26 * 60 * 60_000;
const RESIGN_WAIT_MS = 5_000;
const APPLE_EPOCH_UNIX_S = 978307200;
const APPLE_EPOCH_UNIX_MS = BigInt(APPLE_EPOCH_UNIX_S) * 1000n;
const DEFAULT_SMS_SYNC_SINCE = "2026-12-14T00:00:00-08:00";
const DEFAULT_SMS_SYNC_DAYS = 7;

class SmsSyncError extends Error {}

/**
 * Local smsSyncHour:00 strictly after `now`; built with local Date setters so
 * DST does not shift the run.
 */
export function nextRunAt(now, hour = 3) {
  const from = now instanceof Date ? new Date(now.getTime()) : new Date(now);
  const numeric = Number(hour);
  const targetHour = Number.isInteger(numeric) ? ((numeric % 24) + 24) % 24 : 3;
  const next = new Date(
    from.getFullYear(),
    from.getMonth(),
    from.getDate(),
    targetHour,
    0,
    0,
    0,
  );
  if (next.getTime() <= from.getTime()) next.setDate(next.getDate() + 1);
  return next;
}

/**
 * Apple date (ns since 2001-01-01 UTC) → ISO string. Values under 1e12 are
 * treated as seconds; 0/null/garbage → null.
 */
export function appleDateToIso(value) {
  if (value === null || value === undefined || value === "") return null;
  const numeric = Number(value);
  if (!Number.isFinite(numeric) || numeric <= 0) return null;
  const seconds = numeric >= 1e12 ? numeric / 1e9 : numeric;
  const date = new Date((seconds + APPLE_EPOCH_UNIX_S) * 1000);
  return Number.isFinite(date.getTime()) ? date.toISOString() : null;
}

/** Date → Apple nanoseconds since 2001-01-01 UTC, as a SQLite-safe integer string. */
export function toAppleNs(date) {
  const value = date instanceof Date ? date : new Date(date);
  const ms = value.getTime();
  if (!Number.isFinite(ms)) throw new Error("invalid date");
  return ((BigInt(Math.trunc(ms)) - APPLE_EPOCH_UNIX_MS) * 1_000_000n).toString();
}

/** The `since` cutoff: the later of config.smsSyncSince and now − smsSyncDays. */
export function smsSyncSince(now, config) {
  const current = now instanceof Date ? now : new Date(now);
  const daysNum = Number(config?.smsSyncDays);
  const days = Number.isFinite(daysNum) && daysNum > 0 ? daysNum : DEFAULT_SMS_SYNC_DAYS;
  const configured = typeof config?.smsSyncSince === "string" ? config.smsSyncSince.trim() : "";
  const floorMs = Date.parse(configured || DEFAULT_SMS_SYNC_SINCE);
  const rollingMs = current.getTime() - days * DAY_MS;
  return new Date(Number.isFinite(floorMs) ? Math.max(floorMs, rollingMs) : rollingMs);
}

export function stripAnsi(text) {
  return String(text ?? "")
    .replace(/\u001b\[[0-?]*[ -/]*[@-~]/g, "")
    .replace(/\u001b\][^\u0007\u001b]*(?:\u0007|\u001b\\)/g, "");
}

/** Last 300 chars of a failed command's stderr/stdout, ANSI stripped. */
export function backupErrorText(result) {
  const raw = `${result?.stderr ?? ""}\n${result?.stdout ?? ""}`;
  const cleaned = stripAnsi(raw).trim();
  return cleaned.length > 300 ? cleaned.slice(-300) : cleaned;
}

/** First non-empty line of a Manifest.db `fileID` query, or null. */
export function parseManifestFileId(stdout) {
  const lines = String(stdout ?? "")
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);
  if (!lines.length) return null;
  const fileId = lines[0];
  return /^[0-9A-Za-z._-]+$/.test(fileId) ? fileId : null;
}

/** `<backupDir>/<udid>/<fileID[0:2]>/<fileID>` from a Manifest.db query. */
export function smsDbPathFromManifest(backupDir, udid, stdout) {
  const fileId = parseManifestFileId(stdout);
  if (!fileId) return null;
  return path.join(String(backupDir), String(udid), fileId.slice(0, 2), fileId);
}

export function buildSmsQuery(appleNs) {
  return `select m.guid, m.is_from_me, m.date, m.date_delivered, m.service, m.error,
          m.text, hex(m.attributedBody) as ab, m.cache_has_attachments,
          coalesce(h.id, c.chat_identifier) as handle, c.style as style
     from message m
     left join handle h on h.ROWID = m.handle_id
     left join chat_message_join cmj on cmj.message_id = m.ROWID
     left join chat c on c.ROWID = cmj.chat_id
    where m.date >= ${appleNs}
      and coalesce(m.associated_message_type, 0) = 0
      and coalesce(m.item_type, 0) = 0
    order by m.date`;
}

/** `sqlite3 -json` output → array; empty output is an empty result. */
export function parseSqliteJson(stdout) {
  const text = String(stdout ?? "").trim();
  if (!text) return [];
  const parsed = JSON.parse(text);
  if (!Array.isArray(parsed)) throw new Error("sqlite output is not an array");
  return parsed;
}

/**
 * Map sms.db rows to the hub endpoint's message shape. Rows from group chats
 * (chat.style 43), rows without a handle, and duplicate guids (chat join can
 * repeat a message) are skipped. Text falls back to the attributedBody blob.
 */
export function mapMessageRows(rows) {
  const seen = new Set();
  const out = [];
  for (const row of Array.isArray(rows) ? rows : []) {
    if (!row || typeof row !== "object") continue;
    if (Number(row.style) === 43) continue;
    if (row.handle === null || row.handle === undefined) continue;
    const handle = String(row.handle).trim();
    if (!handle) continue;

    const guid =
      typeof row.guid === "string" ? row.guid.trim() : String(row.guid ?? "").trim();
    if (!guid || seen.has(guid)) continue;
    const at = appleDateToIso(row.date);
    if (!at) continue;
    seen.add(guid);

    let text = null;
    if (typeof row.text === "string" && row.text.length > 0) {
      text = row.text;
    } else if (row.ab !== null && row.ab !== undefined) {
      const decoded = decodeAttributedBody(row.ab);
      text = typeof decoded === "string" && decoded.length > 0 ? decoded : null;
    }

    const errorNumber = Number(row.error);
    const isOut = Number(row.is_from_me) === 1 || row.is_from_me === true;
    const hasAttachments =
      row.cache_has_attachments === true ||
      row.cache_has_attachments === 1 ||
      Number(row.cache_has_attachments) > 0;

    out.push({
      guid,
      handle,
      direction: isOut ? "out" : "in",
      text,
      at,
      deliveredAt: appleDateToIso(row.date_delivered),
      service: typeof row.service === "string" && row.service ? row.service : null,
      error: Number.isFinite(errorNumber) ? errorNumber : 0,
      hasAttachments,
    });
  }
  return out;
}

// ---------------------------------------------------------------------------
// Persisted per-phone result (~/.leadfinder-hub/smssync-state.json)

export async function loadSmsSyncState(ctx) {
  try {
    const raw = await readFile(hubPaths(ctx).smsSyncStateFile, "utf8");
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {};
    return parsed;
  } catch {
    return {};
  }
}

export async function saveSmsSyncState(ctx, data) {
  const file = hubPaths(ctx).smsSyncStateFile;
  await mkdir(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  await writeFile(tmp, `${JSON.stringify(data, null, 2)}\n`, { mode: 0o600 });
  await rename(tmp, file);
}

/** Copy persisted records onto state.phones[].smsSync. */
export function applySmsSyncState(ctx, data) {
  const now = nowDate(ctx);
  const hour = smsSyncHour(ctx);
  for (const phone of ctx.state?.phones ?? []) {
    const saved = data && typeof data === "object" ? data[phone.id] : null;
    phone.smsSync = {
      state: "idle",
      lastAt: saved?.lastAt ?? null,
      lastOk: saved?.lastOk ?? null,
      lastError: saved?.lastError ?? null,
      lastResult: saved?.lastResult ?? null,
      nextAt: nextRunAt(now, hour).toISOString(),
    };
  }
}

function patchSmsSync(ctx, phoneId, patch) {
  const phone = phoneState(ctx.state, phoneId);
  if (!phone) return;
  if (!phone.smsSync || typeof phone.smsSync !== "object") {
    phone.smsSync = {
      state: "idle",
      lastAt: null,
      lastOk: null,
      lastError: null,
      lastResult: null,
      nextAt: null,
    };
  }
  Object.assign(phone.smsSync, patch);
}

async function finishRun(ctx, phoneId, { lastOk, lastError, lastResult }) {
  const finished = nowDate(ctx);
  const record = {
    lastAt: finished.toISOString(),
    lastOk,
    lastError,
    lastResult,
  };
  patchSmsSync(ctx, phoneId, {
    ...record,
    nextAt: nextRunAt(finished, smsSyncHour(ctx)).toISOString(),
  });
  try {
    const data = await loadSmsSyncState(ctx);
    data[phoneId] = record;
    await saveSmsSyncState(ctx, data);
  } catch (err) {
    logWarn(ctx, `cannot persist state for ${phoneId}: ${errorText(err, 200)}`);
  }
  return { ok: lastOk, error: lastError };
}

// ---------------------------------------------------------------------------
// Queue (one phone at a time across the hub)

const queues = new WeakMap();

function queueFor(ctx) {
  let queue = queues.get(ctx);
  if (!queue) {
    queue = { tail: Promise.resolve(), busy: new Set(), active: null };
    queues.set(ctx, queue);
  }
  return queue;
}

export function smsSyncBusy(ctx, phoneId) {
  return queueFor(ctx).busy.has(phoneId);
}

/**
 * Run a text check for one phone, queued behind any running check. Returns
 * { ok, error } and never rejects for an operational failure.
 */
export function runSmsSync(ctx, phoneId, options = {}) {
  const queue = queueFor(ctx);
  if (queue.busy.has(phoneId)) {
    return Promise.resolve({
      ok: false,
      error: "a text check is already queued for this phone",
    });
  }
  patchSmsSync(ctx, phoneId, { state: "queued" });
  queue.busy.add(phoneId);
  const task = queue.tail.then(async () => {
    queue.active = phoneId;
    patchSmsSync(ctx, phoneId, { state: "running" });
    return performSmsSync(ctx, phoneId, options);
  });
  const result = task.finally(() => {
    queue.busy.delete(phoneId);
    if (queue.active === phoneId) queue.active = null;
    patchSmsSync(ctx, phoneId, { state: "idle" });
  });
  queue.tail = result.then(
    () => {},
    () => {},
  );
  return result;
}

async function performSmsSync(ctx, phoneId, options = {}) {
  const cfgPhone = configPhone(ctx, phoneId);
  const phone = phoneState(ctx.state, phoneId);
  if (!cfgPhone || !phone) return { ok: false, error: "unknown phone" };

  const started = nowDate(ctx);
  const backupStartedAt = started.toISOString();
  const since = smsSyncSince(started, ctx.config);
  const reason = options.reason ?? "scheduled";
  let lastOk = false;
  let lastError = null;
  let lastResult = null;

  await waitWhileResigning(ctx, phoneId);
  logInfo(ctx, `check start for ${phoneId} (${reason})`);

  let collected = null;
  let checkError = null;
  try {
    if (isWifiPhone(ctx, phoneId)) throw new SmsSyncError("Wi-Fi phone: needs USB");
    if (!phone.usb?.connected) throw new SmsSyncError("phone is not plugged in");
    collected = await collectMessages(ctx, cfgPhone, since);
  } catch (err) {
    checkError =
      err instanceof SmsSyncError ? err.message : `unexpected error: ${errorText(err, 300)}`;
  }

  if (checkError !== null) {
    lastOk = false;
    lastError = checkError;
    const failureBody = {
      phoneId,
      udid: cfgPhone.udid,
      ok: false,
      error: checkError,
      backupStartedAt,
      backupFinishedAt: nowDate(ctx).toISOString(),
      since: since.toISOString(),
      messages: [],
    };
    try {
      lastResult = (await postWithRetry(ctx, failureBody, phoneId)) ?? null;
    } catch (postErr) {
      logWarn(
        ctx,
        `post failure for ${phoneId} gave up: ${short(errorText(postErr, 200), 200)}`,
      );
    }
    logWarn(ctx, `check failed for ${phoneId}: ${short(checkError, 200)}`);
    return finishRun(ctx, phoneId, { lastOk, lastError, lastResult });
  }

  const successBody = {
    phoneId,
    udid: cfgPhone.udid,
    ok: true,
    backupStartedAt,
    backupFinishedAt: collected.backupFinishedAt,
    since: since.toISOString(),
    messages: collected.messages,
  };
  try {
    const reply = await postWithRetry(ctx, successBody, phoneId);
    lastResult = reply ?? null;
    if (reply && reply.ok === false) {
      lastOk = false;
      lastError = String(reply.error ?? "server rejected text check").slice(0, 300);
    } else {
      lastOk = true;
      lastError = null;
    }
  } catch (postErr) {
    lastOk = false;
    lastError = `post failed: ${errorText(postErr, 300)}`;
    lastResult = null;
    logWarn(
      ctx,
      `post for ${phoneId} gave up after retries: ${short(errorText(postErr, 200), 200)}`,
    );
  }

  if (lastOk) {
    const reply = lastResult ?? {};
    logInfo(
      ctx,
      `check ${phoneId}: ${collected.messages.length} message(s), checked=${reply.checked ?? 0}` +
        ` matched=${reply.matched ?? 0} missing=${reply.missing ?? 0}` +
        ` new=${reply.newMissing ?? 0} failedDelivery=${reply.failedDelivery ?? 0}` +
        ` skipped=${reply.skippedNonAgent ?? 0}`,
    );
  } else {
    logWarn(ctx, `check failed for ${phoneId}: ${short(lastError ?? "unknown error", 200)}`);
  }
  return finishRun(ctx, phoneId, { lastOk, lastError, lastResult });
}

async function postWithRetry(ctx, body, phoneId) {
  let lastError = null;
  for (let attempt = 0; attempt <= POST_RETRIES; attempt += 1) {
    if (attempt > 0) await sleep(ctx, POST_RETRY_DELAY_MS);
    try {
      return await postJson(ctx, "/api/hub/v1/sms-sync", body, POST_TIMEOUT_MS);
    } catch (err) {
      lastError = err;
      if (attempt < POST_RETRIES) {
        logWarn(
          ctx,
          `post ${phoneId} failed (attempt ${attempt + 1}/${POST_RETRIES + 1}): ` +
            `${short(errorText(err, 200), 200)}; retrying in 1 min`,
        );
      }
    }
  }
  throw lastError ?? new Error("post failed");
}

async function collectMessages(ctx, cfgPhone, since) {
  let backupDir;
  try {
    backupDir = await runBackup(ctx, cfgPhone);
  } finally {
    // The backup leaves WDA unauthorized for UI testing (see hub.mjs); a
    // restart re-authorizes it. Best effort — a failure here is WDA's own
    // supervisor's problem, not the text check's.
    try {
      await ctx.restartWda?.(cfgPhone.id, "after text-check backup");
    } catch (err) {
      logWarn(ctx, `WDA restart after backup failed for ${cfgPhone.id}: ${errorText(err, 200)}`);
    }
  }
  const backupFinishedAt = nowDate(ctx).toISOString();
  const sqlite3 = sqlite3For(ctx);

  const manifestDb = path.join(backupDir, String(cfgPhone.udid), "Manifest.db");
  const manifest = await runChecked(
    ctx,
    "manifest query",
    sqlite3,
    [
      // Plain -readonly can't open a backup's WAL-mode Manifest.db ("unable to
      // open database file"); immutable=1 reads it without touching -wal/-shm.
      `file:${manifestDb}?immutable=1`,
      "select fileID from Files where domain='HomeDomain' and relativePath='Library/SMS/sms.db'",
    ],
    MANIFEST_TIMEOUT_MS,
  );
  const dbPath = smsDbPathFromManifest(backupDir, cfgPhone.udid, manifest.stdout);
  if (!dbPath) throw new SmsSyncError("sms.db not found in backup");

  const tmpRoot = hubPaths(ctx).tmp;
  try {
    await mkdir(tmpRoot, { recursive: true });
  } catch (err) {
    throw new SmsSyncError(`cannot create temp dir: ${errorText(err, 300)}`);
  }
  let tmpDir;
  try {
    tmpDir = await mkdtemp(path.join(tmpRoot, "sms-"));
  } catch (err) {
    throw new SmsSyncError(`cannot create temp dir: ${errorText(err, 300)}`);
  }

  try {
    const copyPath = path.join(tmpDir, "sms.db");
    try {
      await copyFile(dbPath, copyPath);
    } catch (err) {
      throw new SmsSyncError(`cannot copy sms.db: ${errorText(err, 300)}`);
    }
    for (const suffix of ["-wal", "-shm"]) {
      try {
        await copyFile(`${dbPath}${suffix}`, `${copyPath}${suffix}`);
      } catch (err) {
        if (err?.code !== "ENOENT") {
          throw new SmsSyncError(`cannot copy sms.db${suffix}: ${errorText(err, 300)}`);
        }
      }
    }

    const query = await runChecked(
      ctx,
      "sms query",
      sqlite3,
      ["-json", copyPath, buildSmsQuery(toAppleNs(since))],
      QUERY_TIMEOUT_MS,
    );
    let rows;
    try {
      rows = parseSqliteJson(query.stdout);
    } catch (err) {
      throw new SmsSyncError(`cannot parse sms query: ${errorText(err, 300)}`);
    }
    return { messages: mapMessageRows(rows), backupFinishedAt };
  } finally {
    await rm(tmpDir, { recursive: true, force: true }).catch(() => {});
  }
}

async function runBackup(ctx, cfgPhone) {
  const pmd = requireConfig(ctx, "pmd");
  const backupDir = backupDirFor(ctx);
  try {
    await mkdir(backupDir, { recursive: true });
  } catch (err) {
    throw new SmsSyncError(`cannot create backup dir: ${errorText(err, 300)}`);
  }
  let result;
  try {
    result = await ctx.run(
      pmd,
      ["backup2", "backup", "--udid", cfgPhone.udid, "--only", "sms", backupDir],
      { timeoutMs: BACKUP_TIMEOUT_MS },
    );
  } catch (err) {
    throw new SmsSyncError(errorText(err, 300));
  }
  if (!result || result.timedOut || result.code !== 0) {
    const detail = backupErrorText(result);
    if (detail) throw new SmsSyncError(detail);
    throw new SmsSyncError(
      result?.timedOut ? "backup timed out" : `backup failed (exit ${result?.code ?? "?"})`,
    );
  }
  return backupDir;
}

async function runChecked(ctx, label, cmd, args, timeoutMs) {
  let result;
  try {
    result = await ctx.run(cmd, args, { timeoutMs });
  } catch (err) {
    throw new SmsSyncError(`${label} failed: ${short(errorText(err, 300), 300)}`);
  }
  if (!result) throw new SmsSyncError(`${label} failed`);
  if (result.timedOut) {
    const detail = backupErrorText(result);
    throw new SmsSyncError(`${label} timed out${detail ? `: ${detail}` : ""}`);
  }
  if (result.code !== 0) {
    const detail = backupErrorText(result);
    throw new SmsSyncError(
      `${label} failed (exit ${result.code ?? "?"})${detail ? `: ${detail}` : ""}`,
    );
  }
  return result;
}

async function waitWhileResigning(ctx, phoneId) {
  while (phoneIsResigning(ctx, phoneId)) {
    await sleep(ctx, RESIGN_WAIT_MS);
  }
}

function phoneIsResigning(ctx, phoneId) {
  if (typeof ctx?.isResigning === "function") return Boolean(ctx.isResigning(phoneId));
  return isResigning(ctx, phoneId);
}

// ---------------------------------------------------------------------------
// Scheduler

/**
 * Once-a-day runner: fire at smsSyncHour:00 local time, catch up phones whose
 * lastAt is over 26 h old 5 min after startup, and remember phones that were
 * unplugged at the hour so they run when plugged in again.
 */
export function createSmsSyncScheduler(ctx) {
  let loaded = false;
  let ticking = false;
  let firstTick = true;
  let catchUpAt = null;
  let catchUpDone = false;
  let nextAt = nextRunAt(nowDate(ctx), smsSyncHour(ctx));
  const pending = new Set();

  async function ensureLoaded() {
    if (loaded) return;
    loaded = true;
    try {
      applySmsSyncState(ctx, await loadSmsSyncState(ctx));
    } catch (err) {
      logWarn(ctx, `cannot load state: ${errorText(err, 200)}`);
    }
  }

  async function tick() {
    await ensureLoaded();
    if (ticking) return;
    ticking = true;
    try {
      const now = nowDate(ctx);
      const nowMs = now.getTime();
      const hour = smsSyncHour(ctx);

      if (firstTick) {
        firstTick = false;
        catchUpAt = nowMs + STARTUP_CATCHUP_DELAY_MS;
      }

      if (nowMs >= nextAt.getTime()) {
        nextAt = nextRunAt(now, hour);
        for (const phone of ctx.state?.phones ?? []) {
          if (phone.smsSync) phone.smsSync.nextAt = nextAt.toISOString();
          if (!phone.paused) pending.add(phone.id);
        }
      }

      if (!catchUpDone && catchUpAt !== null && nowMs >= catchUpAt) {
        catchUpDone = true;
        for (const phone of ctx.state?.phones ?? []) {
          if (phone.paused) continue;
          const lastMs = phone.smsSync?.lastAt ? Date.parse(phone.smsSync.lastAt) : NaN;
          const stale = !Number.isFinite(lastMs) || nowMs - lastMs >= STALE_MS;
          if (stale) pending.add(phone.id);
        }
      }

      for (const phone of ctx.state?.phones ?? []) {
        if (!pending.has(phone.id)) continue;
        if (phone.paused) {
          pending.delete(phone.id);
          continue;
        }
        if (isWifiPhone(ctx, phone.id)) continue;
        if (!phone.usb?.connected) continue;
        pending.delete(phone.id);
        if (smsSyncBusy(ctx, phone.id)) continue;
        await runSmsSync(ctx, phone.id, { reason: "scheduled" });
      }
    } finally {
      ticking = false;
    }
  }

  function requestSmsSync(phoneId) {
    const cfgPhone = configPhone(ctx, phoneId);
    const phone = phoneState(ctx.state, phoneId);
    if (!cfgPhone || !phone) return { ok: false, error: "unknown phone" };
    if (isWifiPhone(ctx, phoneId)) return { ok: false, error: "Wi-Fi phone: needs USB" };
    if (!phone.usb?.connected) return { ok: false, error: "phone is not plugged in" };
    if (smsSyncBusy(ctx, phoneId)) return { ok: true, started: true };
    runSmsSync(ctx, phoneId, { reason: "manual" }).catch((err) => {
      logWarn(ctx, `manual check ${phoneId} failed: ${short(errorText(err, 200), 200)}`);
    });
    return { ok: true, started: true };
  }

  return {
    tick,
    requestSmsSync,
    getNextAt: () => nextAt,
  };
}

// ---------------------------------------------------------------------------
// Small helpers

function smsSyncHour(ctx) {
  const hour = ctx?.config?.smsSyncHour;
  return Number.isInteger(hour) ? hour : 3;
}

function configPhone(ctx, phoneId) {
  const phones = Array.isArray(ctx?.config?.phones) ? ctx.config.phones : [];
  return phones.find((phone) => phone.id === phoneId);
}

function isWifiPhone(ctx, phoneId) {
  const cfgPhone = configPhone(ctx, phoneId);
  if (cfgPhone?.wdaTransport === "wifi") return true;
  const phone = phoneState(ctx.state, phoneId);
  return phone?.wdaTransport === "wifi";
}

function nowDate(ctx) {
  const value = typeof ctx?.now === "function" ? ctx.now() : Date.now();
  const date = value instanceof Date ? value : new Date(value);
  return Number.isFinite(date.getTime()) ? date : new Date();
}

function sleep(ctx, ms) {
  if (typeof ctx?.sleep === "function") return Promise.resolve(ctx.sleep(ms));
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function expandHomePath(ctx, value) {
  if (value === "~") return hubHome(ctx);
  if (value.startsWith("~/")) return path.join(hubHome(ctx), value.slice(2));
  return value;
}

function backupDirFor(ctx) {
  const configured =
    typeof ctx?.config?.smsBackupDir === "string" ? ctx.config.smsBackupDir.trim() : "";
  if (configured) return expandHomePath(ctx, configured);
  return path.join(hubPaths(ctx).root, "backups");
}

function sqlite3For(ctx) {
  const configured = typeof ctx?.config?.sqlite3 === "string" ? ctx.config.sqlite3.trim() : "";
  return expandHomePath(ctx, configured || "/usr/bin/sqlite3");
}

function requireConfig(ctx, key) {
  const value = ctx?.config?.[key];
  if (typeof value !== "string" || !value.trim()) {
    throw new SmsSyncError(`config.${key} is not set`);
  }
  return expandHomePath(ctx, value.trim());
}

function errorText(err, max = 300) {
  return String(err?.message ?? err ?? "unknown error")
    .split("\n")[0]
    .slice(0, max);
}

function short(text, max) {
  const oneLine = String(text ?? "")
    .replace(/\s+/g, " ")
    .trim();
  return oneLine.length > max ? `${oneLine.slice(0, max - 1)}…` : oneLine;
}

function logInfo(ctx, message) {
  try {
    ctx.log?.info?.(`[smssync] ${message}`);
  } catch {
    // logging is best effort
  }
}

function logWarn(ctx, message) {
  try {
    ctx.log?.warn?.(`[smssync] ${message}`);
  } catch {
    // ditto
  }
}
