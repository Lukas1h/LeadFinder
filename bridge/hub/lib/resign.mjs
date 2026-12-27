// Nightly (and on-demand) WDA re-signing with a free Apple ID.
//
// One re-sign at a time across all phones (a queue): the same PlumeImpactor
// Apple ID cannot run two installs, and the MacBook's old resign.sh had the
// same restriction. While a phone is being re-signed the WDA supervisor stops
// its children (state "resigning"); once the install finishes the supervisor
// may restart them and this module waits up to 3 minutes for /status to be
// ready before calling the run a success.
//
// Work happens in ~/.leadfinder-hub/resign/<phone>/ (wiped each run). The
// steps mirror the MacBook's resign.sh; Appendix A of SPEC.md is the source
// of truth.

import { mkdir, readdir, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import path from "node:path";

import { hubPaths, phoneState, setWda } from "./state.mjs";
import { parseUsbmuxEntries } from "./usb.mjs";

const DAY_MS = 24 * 60 * 60_000;
const PROFILE_ALERT_WINDOW_MS = 48 * 60 * 60_000;
const PLUMESIGN_TIMEOUT_MS = 5 * 60_000;
const ZIP_TIMEOUT_MS = 5 * 60_000;
const COPY_TIMEOUT_MS = 2 * 60_000;
const TOOL_TIMEOUT_MS = 60_000;
const READY_TIMEOUT_MS = 3 * 60_000;
const READY_POLL_MS = 3_000;
const NOT_PLUGGED_RETRY_MS = 10 * 60_000;

class ResignError extends Error {}

/** ~/.leadfinder-hub/resign/<phone>/ plus the known intermediate paths. */
function resignPaths(ctx, phoneId) {
  const base = hubPaths(ctx);
  const safe = String(phoneId).replace(/[^A-Za-z0-9._-]/g, "_");
  const w = path.join(base.resign, safe);
  return {
    w,
    r1: path.join(w, "r1"),
    r1x: path.join(w, "r1x"),
    work: path.join(w, "work"),
    finalx: path.join(w, "finalx"),
    cert: path.join(w, "cert.pem"),
  };
}

/**
 * Local 01:00 (or `hour`) strictly after `now`; DST-safe because it is built
 * with local Date setters rather than by adding 24 h.
 */
export function nextRunAt(now, hour = 1) {
  const from = now instanceof Date ? new Date(now.getTime()) : new Date(now);
  const numeric = Number(hour);
  const targetHour = Number.isInteger(numeric) ? ((numeric % 24) + 24) % 24 : 1;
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

/** `<key>ExpirationDate</key><date>…</date>` from `security cms -D` output. */
export function parseProfileExpiration(plistXml) {
  const match = /<key>\s*ExpirationDate\s*<\/key>\s*<date>([^<]+)<\/date>/i.exec(
    String(plistXml ?? ""),
  );
  if (!match) return null;
  const date = new Date(match[1].trim());
  return Number.isFinite(date.getTime()) ? date : null;
}

export async function loadResignState(ctx) {
  try {
    const raw = await readFile(hubPaths(ctx).resignStateFile, "utf8");
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {};
    return parsed;
  } catch {
    return {};
  }
}

export async function saveResignState(ctx, data) {
  const file = hubPaths(ctx).resignStateFile;
  await mkdir(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  await writeFile(tmp, `${JSON.stringify(data, null, 2)}\n`, { mode: 0o600 });
  await rename(tmp, file);
}

/** Copy persisted records onto state.phones[].resign. */
export function applyResignState(ctx, data) {
  const now = nowDate(ctx);
  const hour = resignHour(ctx);
  for (const phone of ctx.state?.phones ?? []) {
    if (phone.signing !== "free-apple-id") continue;
    const saved = data?.[phone.id];
    phone.resign = {
      lastAt: saved?.lastAt ?? null,
      lastOk: saved?.lastOk ?? null,
      lastError: saved?.lastError ?? null,
      profileExpiresAt: saved?.profileExpiresAt ?? null,
      nextAt: nextRunAt(now, hour).toISOString(),
    };
  }
}

// ---------------------------------------------------------------------------
// Queue

const queues = new WeakMap();

function queueFor(ctx) {
  let queue = queues.get(ctx);
  if (!queue) {
    queue = { tail: Promise.resolve(), busy: new Set(), installing: new Set() };
    queues.set(ctx, queue);
  }
  return queue;
}

function enqueue(ctx, phoneId, task) {
  const queue = queueFor(ctx);
  queue.busy.add(phoneId);
  const result = queue.tail.then(async () => {
    try {
      return await task();
    } finally {
      queue.busy.delete(phoneId);
      queue.installing.delete(phoneId);
    }
  });
  queue.tail = result.then(
    () => {},
    () => {},
  );
  return result;
}

/** True while a re-sign is actually running for this phone (WDA must stop). */
export function isResigning(ctx, phoneId) {
  return queueFor(ctx).installing.has(phoneId);
}

function isQueued(ctx, phoneId) {
  return queueFor(ctx).busy.has(phoneId);
}

// ---------------------------------------------------------------------------
// One re-sign

/**
 * Re-sign and reinstall WDA for one phone.
 * Returns { ok, error }; never rejects for an operational failure.
 */
export async function resignPhone(ctx, phoneId, options = {}) {
  if (isQueued(ctx, phoneId)) {
    return { ok: false, error: "a re-sign is already queued for this phone" };
  }
  return enqueue(ctx, phoneId, () => runResign(ctx, phoneId, options));
}

async function runResign(ctx, phoneId, options) {
  const queue = queueFor(ctx);
  const cfgPhone = configPhone(ctx, phoneId);
  const phone = phoneState(ctx.state, phoneId);
  if (!cfgPhone || !phone) return { ok: false, error: "unknown phone" };
  if (isWifiPhone(ctx, phoneId)) {
    return { ok: false, error: "Wi-Fi phone: needs USB" };
  }
  if ((cfgPhone.signing ?? phone.signing) !== "free-apple-id") {
    return { ok: false, error: "phone is not signed with a free Apple ID" };
  }
  if (phone.paused) return { ok: false, error: "phone is paused" };
  if (!phone.usb?.connected) return { ok: false, error: "phone is not plugged in" };

  const hour = resignHour(ctx);
  const startedAt = nowDate(ctx);
  const startedIso = startedAt.toISOString();
  const reason = options.reason ?? "manual";
  const paths = resignPaths(ctx, phoneId);
  const previousExpiry = phone.resign?.profileExpiresAt ?? null;
  let profileExpiresAt = previousExpiry;
  let ok = false;
  let error = null;

  queue.installing.add(phoneId);
  setWda(ctx.state, phoneId, { state: "resigning", since: startedIso });
  logInfo(ctx, `resign start for ${phoneId} (${reason})`);

  try {
    const expiry = await installWda(ctx, cfgPhone, paths);
    if (expiry) profileExpiresAt = expiry.toISOString();
    ok = true;
  } catch (err) {
    error =
      err instanceof ResignError
        ? err.message
        : `unexpected error: ${err?.message ?? err}`;
  }

  // Out of the way: let the WDA supervisor start the runner again while we
  // wait for /status below.
  queue.installing.delete(phoneId);
  if (phone.usb?.connected && !phone.paused) {
    setWda(ctx.state, phoneId, {
      state: "starting",
      since: new Date(nowMs(ctx)).toISOString(),
    });
  }
  await nudgeSupervisor(ctx, phoneId);

  if (ok) {
    const ready = await waitForReady(ctx, phoneId, {
      timeoutMs: options.readyTimeoutMs ?? READY_TIMEOUT_MS,
      pollMs: options.pollMs ?? READY_POLL_MS,
    });
    if (!ready) {
      ok = false;
      error = "installed but WebDriverAgent did not start";
    }
  }

  const record = {
    lastAt: startedIso,
    lastOk: ok,
    lastError: ok ? null : error,
    profileExpiresAt: profileExpiresAt ?? null,
  };
  phone.resign = {
    ...record,
    nextAt: nextRunAt(nowDate(ctx), hour).toISOString(),
  };

  try {
    const data = await loadResignState(ctx);
    data[phoneId] = record;
    await saveResignState(ctx, data);
  } catch (err) {
    logWarn(ctx, `cannot persist resign state: ${err?.message ?? err}`);
  }

  if (ok) {
    await safeClear(ctx, `resign:${phoneId}`);
    logInfo(ctx, `resign ok for ${phoneId}${profileExpiresAt ? ` (profile until ${profileExpiresAt})` : ""}`);
  } else {
    const body = short(error, 300);
    await safeAlert(ctx, `resign:${phoneId}`, {
      phoneId,
      title: `Re-sign failed: ${phone.label ?? phoneId}`,
      body,
    });
    logWarn(ctx, `resign failed for ${phoneId}: ${body}`);
  }

  await maybeAlertProfileExpiring(ctx, phoneId, profileExpiresAt, nowDate(ctx));
  return { ok, error: ok ? null : error };
}

async function installWda(ctx, cfgPhone, paths) {
  const app = requireConfig(ctx, "wdaApp");
  const plumesign = requireConfig(ctx, "plumesign");
  const rcodesign = ctx.config?.rcodesign || "rcodesign";
  const pmd = requireConfig(ctx, "pmd");
  const bundleId = cfgPhone.bundleId;
  if (!bundleId) throw new ResignError("phone has no bundleId in config");

  const appName = path.basename(app);
  const binaryName = appName.replace(/\.app$/i, "");

  await rm(paths.w, { recursive: true, force: true });

  // 1. App → Payload, zip.
  await mkdir(path.join(paths.r1, "Payload"), { recursive: true });
  await step(ctx, "copy app", "cp", ["-R", app, path.join(paths.r1, "Payload")], {
    timeoutMs: COPY_TIMEOUT_MS,
  });
  await step(ctx, "zip r1", "zip", ["-qr", "../r1.ipa", "Payload"], {
    cwd: paths.r1,
    timeoutMs: ZIP_TIMEOUT_MS,
  });

  // 2. PlumeImpactor signs a first copy so a provisioning profile exists.
  await step(
    ctx,
    "plumesign sign",
    plumesign,
    ["sign", "-p", "r1.ipa", "--apple-id", "--custom-identifier", bundleId, "-o", "r1-signed.ipa"],
    { cwd: paths.w, timeoutMs: PLUMESIGN_TIMEOUT_MS },
  );

  // 3. Pull the signing certificate back out of the signed app.
  await mkdir(paths.r1x, { recursive: true });
  await step(ctx, "unzip signed", "unzip", ["-q", "r1-signed.ipa", "-d", "r1x"], {
    cwd: paths.w,
    timeoutMs: TOOL_TIMEOUT_MS,
  });
  await step(
    ctx,
    "extract certificate",
    "codesign",
    ["-d", "--extract-certificates=cert", path.join("Payload", appName, binaryName)],
    { cwd: paths.r1x, timeoutMs: TOOL_TIMEOUT_MS },
  );
  await step(
    ctx,
    "convert certificate",
    "openssl",
    ["x509", "-inform", "DER", "-in", "r1x/cert0", "-out", "cert.pem"],
    { cwd: paths.w, timeoutMs: TOOL_TIMEOUT_MS },
  );

  // 4. rcodesign signs the embedded xctest with the Plume key + certificate.
  // plumesign keeps one key per account under keys/<team id>/; the account
  // that just signed is the certificate's OU (several accounts may be saved).
  let teamId = null;
  try {
    const subject = await ctx.run("openssl", ["x509", "-in", "cert.pem", "-noout", "-subject"], {
      cwd: paths.w,
      timeoutMs: TOOL_TIMEOUT_MS,
    });
    teamId = /OU\s*=\s*([A-Z0-9]{10})/.exec(String(subject?.stdout ?? ""))?.[1] ?? null;
  } catch {
    teamId = null;
  }
  const key = await findKey(ctx, teamId);
  await mkdir(path.join(paths.work, "Payload"), { recursive: true });
  await step(ctx, "copy app for rcodesign", "cp", ["-R", app, path.join(paths.work, "Payload")], {
    timeoutMs: COPY_TIMEOUT_MS,
  });
  await step(
    ctx,
    "rcodesign",
    rcodesign,
    [
      "sign",
      "--pem-file",
      key,
      "--pem-file",
      paths.cert,
      path.join(paths.work, "Payload", appName, "PlugIns", "WebDriverAgentRunner.xctest"),
    ],
    { timeoutMs: COPY_TIMEOUT_MS },
  );

  // 5. Repackage, 6. install through PlumeImpactor.
  await step(ctx, "zip wda", "zip", ["-qr", "../wda-signed-in.ipa", "Payload"], {
    cwd: paths.work,
    timeoutMs: ZIP_TIMEOUT_MS,
  });

  const deviceId = await usbmuxDeviceId(ctx, cfgPhone.udid);
  const install = await step(
    ctx,
    "plumesign install",
    plumesign,
    [
      "sign",
      "-p",
      "wda-signed-in.ipa",
      "--apple-id",
      "--custom-identifier",
      bundleId,
      "--register-and-install",
      "--udid",
      String(deviceId),
      "-o",
      "final.ipa",
    ],
    { cwd: paths.w, timeoutMs: PLUMESIGN_TIMEOUT_MS },
  );
  if (!`${install.stdout}\n${install.stderr}`.includes("Installation complete")) {
    throw new ResignError('plumesign did not print "Installation complete"');
  }

  // The profile's expiry is informational; never fail a good install over it.
  return readProfileExpiration(ctx, paths, appName);
}

async function readProfileExpiration(ctx, paths, appName) {
  try {
    await ctx.run("unzip", ["-q", "final.ipa", "-d", "finalx"], {
      cwd: paths.w,
      timeoutMs: TOOL_TIMEOUT_MS,
    });
    const provision = path.join(paths.finalx, "Payload", appName, "embedded.mobileprovision");
    const result = await ctx.run("security", ["cms", "-D", "-i", provision], {
      timeoutMs: TOOL_TIMEOUT_MS,
    });
    if (result.code !== 0 || result.timedOut) return null;
    return parseProfileExpiration(result.stdout);
  } catch {
    return null;
  }
}

async function usbmuxDeviceId(ctx, udid) {
  const pmd = requireConfig(ctx, "pmd");
  const result = await step(ctx, "usbmux list", pmd, ["usbmux", "list"], {
    timeoutMs: TOOL_TIMEOUT_MS,
  });
  const entry = parseUsbmuxEntries(result.stdout).find((item) => item.udid === udid);
  if (!entry) throw new ResignError("phone not found on usbmux");
  if (Number.isFinite(entry.deviceId)) return entry.deviceId;
  // `pmd usbmux list` (11.x) prints no DeviceID; ask usbmuxd through
  // pymobiledevice3's Python API, as the MacBook's resign.sh did.
  const python = ctx.config?.python;
  if (!python) throw new ResignError("usbmux entry has no DeviceID (config.python not set)");
  const found = await step(ctx, "usbmux devid", python, ["-c", USBMUX_DEVID_PY, udid], {
    timeoutMs: TOOL_TIMEOUT_MS,
  });
  const devid = Number(String(found.stdout ?? "").trim());
  if (!Number.isInteger(devid) || devid <= 0) throw new ResignError("phone not on USB (no usbmux DeviceID)");
  return devid;
}

const USBMUX_DEVID_PY = `
import asyncio, sys
from pymobiledevice3 import usbmux
async def main():
    m = await usbmux.create_mux(); await m.get_device_list(0.5)
    for d in m.devices:
        if d.serial == sys.argv[1] and d.connection_type == "USB": print(d.devid); return
asyncio.run(main())
`;

async function findKey(ctx, teamId = null) {
  const base = requireConfig(ctx, "plumeKeyGlob");
  if (teamId) {
    const exact = path.join(base, teamId, "key.pem");
    try {
      await stat(exact);
      return exact;
    } catch {
      // fall back to the first key directory
    }
  }
  let entries = [];
  try {
    entries = await readdir(base, { withFileTypes: true });
  } catch {
    entries = [];
  }
  const dirs = entries
    .filter((entry) => entry.isDirectory())
    .map((entry) => entry.name)
    .sort();
  for (const dir of dirs) {
    const candidate = path.join(base, dir, "key.pem");
    try {
      await stat(candidate);
      return candidate;
    } catch {
      // try the next key directory
    }
  }
  throw new ResignError(`no key.pem under ${base}`);
}

async function step(ctx, label, cmd, args, { cwd, timeoutMs } = {}) {
  let result;
  try {
    result = await ctx.run(cmd, args, { cwd, timeoutMs });
  } catch (err) {
    throw new ResignError(`${label} failed: ${short(err?.message ?? err, 300)}`);
  }
  if (result.timedOut) throw new ResignError(`${label} timed out`);
  if (result.code !== 0) {
    const detail = failureDetail(`${result.stderr ?? ""}\n${result.stdout ?? ""}`);
    throw new ResignError(
      `${label} failed (exit ${result.code ?? "?"})${detail ? `: ${short(detail, 200)}` : ""}`,
    );
  }
  return result;
}

/**
 * The useful part of a failed tool's output. plumesign logs INFO/DEBUG lines
 * (whole HTTP bodies) before its one "Error: ..." line, so prefer that line,
 * then any line that isn't a log line.
 */
function failureDetail(output) {
  const lines = String(output).split("\n").map((line) => line.trim()).filter(Boolean);
  const errorLine = lines.find((line) => /^error\b/i.test(line));
  if (errorLine) return errorLine;
  const plain = lines.filter((line) => !/^\[\d{4}-\d\d-\d\dT[^\]]*\s(DEBUG|INFO|TRACE)\s/.test(line));
  return (plain.length ? plain : lines).slice(-3).join(" | ");
}

// ---------------------------------------------------------------------------
// Readiness

async function waitForReady(ctx, phoneId, { timeoutMs, pollMs }) {
  // Wall-clock deadline on purpose: the poll loop sleeps with real timers, and
  // a test clock that does not advance must not turn this into an endless loop.
  const deadline = Date.now() + Math.max(0, timeoutMs);
  for (;;) {
    const phone = phoneState(ctx.state, phoneId);
    if (phone?.wda?.state === "ready") return true;
    if (Date.now() >= deadline) return false;
    await sleep(Math.max(1, pollMs));
    await nudgeSupervisor(ctx, phoneId);
  }
}

async function nudgeSupervisor(ctx, phoneId) {
  if (typeof ctx.wdaTick !== "function") return;
  try {
    await ctx.wdaTick(phoneId);
  } catch {
    // a supervisor tick failure must not break the resign result
  }
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

// ---------------------------------------------------------------------------
// Alerts

async function maybeAlertProfileExpiring(ctx, phoneId, profileExpiresAt, now) {
  if (!profileExpiresAt) return;
  const expires = Date.parse(profileExpiresAt);
  if (!Number.isFinite(expires)) return;

  const remaining = expires - now.getTime();
  if (remaining >= PROFILE_ALERT_WINDOW_MS) {
    await safeClear(ctx, `profile-expiring:${phoneId}`);
    return;
  }

  const phone = phoneState(ctx.state, phoneId);
  const hours = Math.max(0, Math.round(remaining / (60 * 60_000)));
  await safeAlert(ctx, `profile-expiring:${phoneId}`, {
    phoneId,
    title: `WDA profile expiring: ${phone?.label ?? phoneId}`,
    body: `profile expires ${new Date(expires).toISOString()} (${hours}h)`,
  });
}

async function safeAlert(ctx, key, payload) {
  try {
    await ctx.alert?.(key, payload);
  } catch (err) {
    logWarn(ctx, `alert ${key} failed: ${err?.message ?? err}`);
  }
}

async function safeClear(ctx, key) {
  try {
    await ctx.clearAlert?.(key);
  } catch (err) {
    logWarn(ctx, `clearAlert ${key} failed: ${err?.message ?? err}`);
  }
}

// ---------------------------------------------------------------------------
// Scheduler

/**
 * Once-a-day runner. `tick()` every 30 s: fire at `resignHour`:00 local time,
 * catch up at startup when a phone's `lastAt` is over 24 h old, and re-sign
 * phones missed earlier (a phone that was unplugged at 01:00 is retried every
 * 10 min, with the "not plugged in" alert at most once per day).
 */
export function createResignScheduler(ctx) {
  let loaded = false;
  let running = false;
  let firstTick = true;
  let nextAt = nextRunAt(nowDate(ctx), resignHour(ctx));
  const retryAfter = new Map();
  const notifiedDay = new Map();

  async function ensureLoaded() {
    if (loaded) return;
    loaded = true;
    try {
      applyResignState(ctx, await loadResignState(ctx));
    } catch (err) {
      logWarn(ctx, `cannot load resign state: ${err?.message ?? err}`);
    }
  }

  async function tick() {
    await ensureLoaded();
    if (running) return;
    running = true;
    try {
      const now = nowDate(ctx);
      const clockDue = now.getTime() >= nextAt.getTime();
      if (clockDue) nextAt = nextRunAt(now, resignHour(ctx));
      const catchUp = firstTick;
      firstTick = false;

      // Profile-expiry alerts are refreshed on every tick, including for
      // phones that are paused or unplugged.
      for (const phone of ctx.state?.phones ?? []) {
        if (phone.signing !== "free-apple-id") continue;
        if (isWifiPhone(ctx, phone.id)) continue;
        await maybeAlertProfileExpiring(
          ctx,
          phone.id,
          phone.resign?.profileExpiresAt ?? null,
          now,
        );
      }

      for (const phone of ctx.state?.phones ?? []) {
        if (phone.signing !== "free-apple-id" || phone.paused) continue;
        if (isWifiPhone(ctx, phone.id)) continue;
        if (isQueued(ctx, phone.id)) continue;

        const lastAt = phone.resign?.lastAt ? Date.parse(phone.resign.lastAt) : NaN;
        const stale = !Number.isFinite(lastAt) || now.getTime() - lastAt >= DAY_MS;
        const retryDue = now.getTime() >= (retryAfter.get(phone.id) ?? Number.POSITIVE_INFINITY);
        if (!clockDue && !(catchUp && stale) && !retryDue) continue;

        if (!phone.usb?.connected) {
          const day = localDay(now);
          if (notifiedDay.get(phone.id) !== day) {
            notifiedDay.set(phone.id, day);
            await safeAlert(ctx, `resign:${phone.id}`, {
              phoneId: phone.id,
              title: `Re-sign skipped: ${phone.label ?? phone.id}`,
              body: "couldn't re-sign: not plugged in",
            });
          }
          retryAfter.set(phone.id, now.getTime() + NOT_PLUGGED_RETRY_MS);
          continue;
        }

        retryAfter.delete(phone.id);
        await resignPhone(ctx, phone.id, { reason: "scheduled" });
      }
    } finally {
      running = false;
    }
  }

  return {
    tick,
    resignPhone: (phoneId, options) => resignPhone(ctx, phoneId, options),
    requestResign: (phoneId, reason) =>
      resignPhone(ctx, phoneId, { reason: reason ?? "requested" }),
    isResigning: (phoneId) => isResigning(ctx, phoneId),
    getNextAt: () => nextAt,
  };
}

/** The object wda.mjs takes as ctx.resign; scheduler methods included. */
export function createResignController(ctx) {
  return {
    resignPhone: (phoneId, options) => resignPhone(ctx, phoneId, options),
    requestResign: (phoneId, reason) =>
      resignPhone(ctx, phoneId, { reason: reason ?? "requested" }),
    isResigning: (phoneId) => isResigning(ctx, phoneId),
  };
}

// ---------------------------------------------------------------------------
// Small helpers

function resignHour(ctx) {
  const hour = ctx?.config?.resignHour;
  return Number.isInteger(hour) ? hour : 1;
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

function requireConfig(ctx, key) {
  const value = ctx?.config?.[key];
  if (typeof value !== "string" || !value.trim()) {
    throw new ResignError(`config.${key} is not set`);
  }
  return value;
}

function nowDate(ctx) {
  const value = typeof ctx?.now === "function" ? ctx.now() : Date.now();
  const date = value instanceof Date ? value : new Date(value);
  return Number.isFinite(date.getTime()) ? date : new Date();
}

function nowMs(ctx) {
  return nowDate(ctx).getTime();
}

function localDay(date) {
  return `${date.getFullYear()}-${date.getMonth() + 1}-${date.getDate()}`;
}

function short(text, max) {
  const oneLine = String(text ?? "")
    .replace(/\s+/g, " ")
    .trim();
  return oneLine.length > max ? `${oneLine.slice(0, max - 1)}…` : oneLine;
}

function logInfo(ctx, message) {
  try {
    ctx.log?.info?.(`[resign] ${message}`);
  } catch {
    // logging is best effort
  }
}

function logWarn(ctx, message) {
  try {
    ctx.log?.warn?.(`[resign] ${message}`);
  } catch {
    // ditto
  }
}
