#!/usr/bin/env node
// LeadFinder iMessage bridge.
//
// Runs on a macOS user signed into one Apple ID in Messages. It only makes
// OUTBOUND HTTPS calls to the configured LeadFinder server:
//   - every 60 s: heartbeat (account check + aliases)
//   - every 10 s: next job, iMessage first with SMS fallback via the line
//     iPhone's Text Message Forwarding
//   - every  5 s: ingest new chat.db rows
//
// Hard rules enforced here: iMessage is tried first; SMS is only used after
// part 1 fails or is refused, only through Messages' SMS account, and every
// SMS row is verified against expectedPhone before success is reported. Message
// text is never interpolated into AppleScript, no message bodies or full phone
// numbers are ever logged, and every network failure backs off instead of
// crashing. A multi-part job stops after the parts it already sent if the
// recipient texts back while it waits between them.

import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { parseArgs } from "node:util";

import { checkAccount, canonicalPhone, sentFromLine } from "./lib/accounts.mjs";
import { decodeAttributedBody } from "./lib/attributed-body.mjs";
import { ApiClient, describeNetworkError } from "./lib/api.mjs";
import {
  MAX_ATTACHMENT_BYTES,
  parseAttachments,
  sanitizeJobDirName,
} from "./lib/attachments.mjs";
import {
  DEFAULT_CHAT_DB,
  fetchOutboundAfter,
  fetchRowsAfter,
  getFirstRowIdSinceDays,
  getMaxRowId,
  isRecentRow,
  rowBody,
  rowsToMessages,
  countMessagesWithPhone,
  sampleAttributedBodies,
  sameHandle,
} from "./lib/chatdb.mjs";
import { parseDelays } from "./lib/delays.mjs";
import { collectHostInfo } from "./lib/host.mjs";
import { waitBeforePart } from "./lib/interrupt.mjs";
import { selectLineMessages } from "./lib/line-threads.mjs";
import { createLogger, maskHandle, sanitizeMessage } from "./lib/log.mjs";
import {
  checkSmsSender,
  decidePartOneMode,
  isServiceRow,
} from "./lib/routing.mjs";
import { getSmsAccountCount, sendAttachment, sendImessage, sendSms } from "./lib/send.mjs";
import { VERSION } from "./lib/version.mjs";

const HEARTBEAT_MS = 60_000;
const NEXT_MS = 3_000;
const INGEST_MS = 5_000;

const PART_ONE_TIMEOUT_MS = 20_000;
const PART_ONE_POLL_MS = 1_000;

const CONFIRM_TIMEOUT_MS = 45_000;
const CONFIRM_POLL_MS = 2_000;
const CONFIRM_GRACE_MS = 3_000;
// SMS rows can flip to a non-zero error seconds after they first appear
// clean (2026-12-10: a relayed part 2 showed error 0 when the bridge
// confirmed at ~6 s, then error 4 — the dual-SIM relay iPhone had failed
// the line's SIM and retried the part from the other number). Require the
// rows to stay complete, verified and error-free for this long before an
// SMS job is booked as sent.
const SMS_CONFIRM_GRACE_MS = 20_000;

// Attachments are downloaded here because Messages cannot send a file from an
// arbitrary sandboxed path; ~/Pictures is always readable by Messages.
const ATTACHMENT_ROOT = path.join(os.homedir(), "Pictures", "LeadFinder Bridge");

const MAX_BATCHES_PER_INGEST = 5;
const MAX_JOB_PARTS = 20;
const MAX_QUEUED_RESULTS = 20;
const CHAT_ERROR_LOG_INTERVAL_MS = 5 * 60_000;

const logger = createLogger();

// launchd owns our stdout; if the log path disappears, don't crash on EPIPE.
process.stdout.on("error", () => {});

process.on("unhandledRejection", (err) => {
  logger.error(`unhandled rejection: ${sanitizeMessage(err?.message || err)}`);
});
process.on("uncaughtException", (err) => {
  logger.error(`uncaught exception: ${sanitizeMessage(err?.message || err)}`);
});

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function shortId(id) {
  return String(id ?? "").slice(0, 8);
}

function betweenPartPauseMs() {
  return 2_000 + Math.floor(Math.random() * 2_001); // 2–4 s
}

function rowErrorCode(row) {
  const code = Number(row?.error ?? 0);
  return Number.isInteger(code) ? code : 0;
}

function isDeliveredRow(row) {
  return Number(row?.dateDelivered ?? 0) > 0;
}

/** checkAccount failed only because chat.db could not be read (lib/accounts.mjs). */
function isChatDbReadError(account) {
  return typeof account?.error === "string" && account.error.startsWith("chat.db:");
}

function formatAliases(aliases) {
  return aliases.length > 0 ? aliases.map(maskHandle).join(", ") : "(none)";
}

function isValidJob(job) {
  return Boolean(
    job &&
      typeof job.id === "string" &&
      job.id.length > 0 &&
      typeof job.to === "string" &&
      canonicalPhone(job.to) &&
      Array.isArray(job.parts) &&
      job.parts.length > 0 &&
      job.parts.length <= MAX_JOB_PARTS &&
      job.parts.every((part) => typeof part === "string" && part.trim().length > 0),
  );
}

function bodyMatches(body, part) {
  const left = typeof body === "string" ? body.trim().normalize("NFC") : "";
  const right = typeof part === "string" ? part.trim().normalize("NFC") : "";
  return right.length > 0 && left === right;
}

function parsePositiveDays(raw) {
  if (!/^\d+$/.test(String(raw ?? ""))) return null;
  const value = Number(raw);
  if (!Number.isSafeInteger(value) || value <= 0 || value > 3650) return null;
  return value;
}

async function loadConfig(configPath) {
  let raw;
  try {
    raw = await readFile(configPath, "utf8");
  } catch (err) {
    if (err?.code === "ENOENT") {
      throw new Error("config file not found");
    }
    throw new Error(`cannot read config (${err?.code || err?.message || err})`);
  }

  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new Error("config is not valid JSON");
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error("config must be a JSON object");
  }

  const url = typeof parsed.url === "string" ? parsed.url.trim().replace(/\/+$/, "") : "";
  let parsedUrl;
  try {
    parsedUrl = new URL(url);
  } catch {
    throw new Error("config.url is not a valid URL");
  }
  if (parsedUrl.protocol !== "http:" && parsedUrl.protocol !== "https:") {
    throw new Error("config.url must use http:// or https://");
  }

  const token = typeof parsed.token === "string" ? parsed.token.trim() : "";
  if (!token) throw new Error("config.token is missing");

  const expectedPhone = typeof parsed.expectedPhone === "string" ? parsed.expectedPhone.trim() : "";
  if (!canonicalPhone(expectedPhone)) {
    throw new Error("config.expectedPhone must be an E.164 phone number");
  }

  const expectedAppleId =
    typeof parsed.expectedAppleId === "string" && parsed.expectedAppleId.includes("@")
      ? parsed.expectedAppleId.trim().toLowerCase()
      : null;

  // Options for a line on a shared Apple ID (Portland's 971 on Lukas's main
  // one): upload only the line's conversations, no SMS fallback (the iPhone
  // holds two lines), and don't judge the account by the newest outbound
  // message (his personal texts sync in) — every send is still verified.
  const onlyLineMessages = parsed.onlyLineMessages === true;
  const smsFallback = parsed.smsFallback !== false;
  const verifyLatestNumber = parsed.verifyLatestNumber !== false;

  return { url, token, expectedPhone, expectedAppleId, onlyLineMessages, smsFallback, verifyLatestNumber };
}

async function readState(statePath) {
  try {
    const raw = await readFile(statePath, "utf8");
    const parsed = JSON.parse(raw);
    const lastRowId = Number(parsed?.lastRowId);
    if (!Number.isSafeInteger(lastRowId) || lastRowId < 0) {
      logger.warn(`state: invalid lastRowId in ${statePath}; ignoring it`);
      return null;
    }
    return { lastRowId };
  } catch (err) {
    if (err?.code === "ENOENT") return null;
    logger.warn(`state: cannot read ${statePath} (${sanitizeMessage(err?.message || err)}); ignoring it`);
    return null;
  }
}

async function persistCursor(statePath, cursor) {
  if (!Number.isSafeInteger(cursor) || cursor < 0) return;
  try {
    await mkdir(path.dirname(statePath), { recursive: true });
    const tempPath = `${statePath}.${process.pid}.tmp`;
    await writeFile(tempPath, `${JSON.stringify({ lastRowId: cursor })}\n`, {
      encoding: "utf8",
      mode: 0o600,
    });
    await rename(tempPath, statePath);
  } catch (err) {
    logger.error(`state: cannot write ${statePath} (${sanitizeMessage(err?.message || err)})`);
  }
}

async function checkServer(baseUrl) {
  try {
    const response = await fetch(baseUrl, {
      method: "GET",
      redirect: "follow",
      signal: AbortSignal.timeout(10_000),
    });
    try {
      await response.body?.cancel();
    } catch {
      // body already consumed / unavailable
    }
    return `reachable (HTTP ${response.status})`;
  } catch (err) {
    return `unreachable (${describeNetworkError(err)})`;
  }
}

async function runCheck({ config, configPath, statePath }) {
  logger.info(`leadfinder-bridge ${VERSION} (check)`);
  logger.info(
    `config: ${configPath} (url=${config.url}, token=set, expectedPhone=${maskHandle(config.expectedPhone)})`,
  );

  const account = await checkAccount(config.expectedPhone, config.expectedAppleId, { verifyLatestNumber: config.verifyLatestNumber });
  if (account.error) {
    logger.error(`aliases: unreadable — ${account.error}`);
  } else {
    logger.info(
      `aliases: ${formatAliases(account.aliases)} (${account.aliases.length} phone(s), ${account.aliasCount} alias(es) total; masked)`,
    );
  }
  logger.info(
    `accountOk: ${account.ok}` +
      (account.ok
        ? ""
        : ` — ${account.error || "newest outbound message didn't leave from"} (expected ${maskHandle(config.expectedPhone)})`),
  );

  try {
    const smsAccounts = await getSmsAccountCount();
    logger.info(
      smsAccounts > 0
        ? "SMS relay: yes (SMS account present)"
        : "SMS relay: no (no SMS account present — enable Text Message Forwarding on the line iPhone)",
    );
  } catch (err) {
    logger.warn(
      `SMS relay: no (could not check SMS account: ${sanitizeMessage(err?.message || err)})`,
    );
  }

  let maxRowId = null;
  try {
    maxRowId = await getMaxRowId();
    logger.info(`chat.db: readable (${DEFAULT_CHAT_DB}), max ROWID ${maxRowId}`);

    try {
      const sample = await sampleAttributedBodies(25);
      let decoded = 0;
      let compared = 0;
      let matched = 0;
      for (const row of sample) {
        const body = decodeAttributedBody(row.attributedBody);
        if (body === null) continue;
        decoded += 1;
        if (typeof row.text === "string" && row.text.length > 0) {
          compared += 1;
          if (body === row.text) matched += 1;
        }
      }
      logger.info(
        `decoder: ${decoded}/${sample.length} recent attributedBody row(s) decoded` +
          (compared > 0 ? `; ${matched}/${compared} matched message.text` : ""),
      );
    } catch (err) {
      logger.warn(`decoder sample: ${sanitizeMessage(err?.message || err)}`);
    }
  } catch (err) {
    logger.error(
      `chat.db: NOT readable — ${sanitizeMessage(err?.message || err)} (grant Full Disk Access to the node binary)`,
    );
  }

  const state = await readState(statePath);
  if (state) {
    logger.info(`state: ${statePath}, lastRowId ${state.lastRowId}`);
  } else {
    logger.info(
      `state: ${statePath}, none` +
        (maxRowId !== null ? ` (first run would start at ROWID ${maxRowId})` : ""),
    );
  }

  logger.info(`server: ${config.url} — ${await checkServer(config.url)}`);
  logger.info("check complete");
  return 0;
}

async function runBridge({ config, configPath, statePath, dryRun, once, backfillDays }) {
  logger.info(
    `leadfinder-bridge ${VERSION} starting${dryRun ? " (dry-run)" : ""}${once ? " (once)" : ""}`,
  );
  logger.info(
    `config: ${configPath} (url=${config.url}, expectedPhone=${maskHandle(config.expectedPhone)}, token=set)`,
  );
  if (dryRun) {
    logger.info("dry-run: no messages will be sent and no HTTP requests will be posted");
  }

  const state = await readState(statePath);
  const storedCursor = state?.lastRowId ?? null;
  if (storedCursor !== null && backfillDays !== null) {
    logger.warn("--backfill-days is only used when no state file exists; ignoring it");
  }

  let maxRowId = null;
  let chatDbError = null;
  let lastChatErrorAt = 0;
  let lastChatErrorMessage = null;

  const describeChatError = (err) => sanitizeMessage(err?.message || err, 300) || "unreadable";

  function logChatError(err) {
    const message = describeChatError(err);
    const now = Date.now();
    if (message !== lastChatErrorMessage || now - lastChatErrorAt > CHAT_ERROR_LOG_INTERVAL_MS) {
      logger.error(`chat.db: ${message} (grant Full Disk Access to the node binary)`);
      lastChatErrorMessage = message;
      lastChatErrorAt = now;
    }
    chatDbError = message;
  }

  async function refreshChatDbStatus() {
    try {
      maxRowId = await getMaxRowId();
      if (chatDbError !== null) {
        logger.info("chat.db: readable again");
        chatDbError = null;
        lastChatErrorMessage = null;
      }
      return true;
    } catch (err) {
      logChatError(err);
      return false;
    }
  }

  await refreshChatDbStatus();

  let cursor = null;
  if (storedCursor !== null) {
    if (maxRowId !== null && storedCursor > maxRowId) {
      logger.warn(
        `state: lastRowId ${storedCursor} is beyond chat.db max ROWID ${maxRowId}; resetting to max`,
      );
      cursor = maxRowId;
      if (!dryRun) await persistCursor(statePath, cursor);
    } else {
      cursor = storedCursor;
    }
  } else if (maxRowId !== null) {
    if (backfillDays !== null) {
      try {
        const firstRowId = await getFirstRowIdSinceDays(backfillDays);
        if (firstRowId > 0) {
          cursor = firstRowId - 1;
          logger.info(`no state: backfilling ${backfillDays} day(s) from ROWID ${cursor + 1}`);
        } else {
          cursor = maxRowId;
          logger.warn(
            `no state: no messages in the last ${backfillDays} day(s); starting at current max ROWID ${cursor} instead of ROWID 0`,
          );
        }
      } catch (err) {
        cursor = maxRowId;
        logChatError(err);
        logger.warn("no state: backfill failed, starting at current max ROWID instead");
      }
    } else {
      cursor = maxRowId;
      logger.info(
        `no state: starting at current max ROWID ${cursor} (existing history is not uploaded)`,
      );
    }
    if (!dryRun) await persistCursor(statePath, cursor);
  }

  async function ensureCursor() {
    if (cursor !== null) return true;
    if (!(await refreshChatDbStatus())) return false;
    if (maxRowId === null) return false;
    cursor = maxRowId;
    if (!dryRun) await persistCursor(statePath, cursor);
    logger.info(
      `no state: starting at current max ROWID ${cursor} (existing history is not uploaded)`,
    );
    return true;
  }

  const api = new ApiClient({
    baseUrl: config.url,
    token: config.token,
    version: VERSION,
    logger,
  });

  const pendingResults = [];
  const timers = [];
  let stopped = false;
  let heartbeating = false;
  let sending = false;
  let ingesting = false;
  let lastPaused = null;
  let ingestCooldownUntil = 0;
  let lastIngestRejectAt = 0;

  async function flushPendingResults() {
    while (pendingResults.length > 0) {
      const payload = pendingResults[0];
      const result = await api.post("result", payload);

      if (result.ok) {
        pendingResults.shift();
        logger.info(`result: queued result for job ${shortId(payload.id)} posted`);
        continue;
      }
      if (result.skipped || result.retryable) break;

      pendingResults.shift();
      logger.error(
        `result: queued result for job ${shortId(payload.id)} rejected (${result.error}); dropped`,
      );
    }
  }

  async function deliverResult(payload) {
    if (dryRun) {
      logger.info(
        `result (dry-run): would POST job=${shortId(payload.id)} ok=${payload.ok}` +
          (payload.error ? ` error=${sanitizeMessage(payload.error, 200)}` : ""),
      );
      return;
    }

    const result = await api.post("result", payload);
    const via = payload.service ? ` via ${payload.service}` : "";

    if (result.ok) {
      if (payload.ok) {
        logger.info(
          `result: job ${shortId(payload.id)} ok${via}` +
            (payload.interrupted ? ` (interrupted after ${payload.sentParts} part(s))` : "") +
            ` (${payload.guids?.length ?? 0} guid(s))`,
        );
      } else {
        logger.warn(
          `result: job ${shortId(payload.id)} failed${via}` +
            (payload.partial ? " (partial: text already sent)" : "") +
            ` — ${sanitizeMessage(payload.error || "unknown error", 200)}`,
        );
      }
      return;
    }

    if (result.skipped || result.retryable) {
      pendingResults.push(payload);
      if (pendingResults.length > MAX_QUEUED_RESULTS) pendingResults.shift();
      logger.warn(
        `result: job ${shortId(payload.id)} not posted (${result.error || "backoff"}); queued for retry`,
      );
    } else {
      logger.error(
        `result: job ${shortId(payload.id)} rejected (${result.error}); dropped`,
      );
    }
  }

  async function readOutboundRows(startRow) {
    try {
      const rows = await fetchOutboundAfter(startRow);
      if (chatDbError !== null) {
        logger.info("chat.db: readable again");
        chatDbError = null;
        lastChatErrorMessage = null;
      }
      return rows;
    } catch (err) {
      logChatError(err);
      return [];
    }
  }

  function rowsPerPart({ rows, recipient, parts, startedAt, service }) {
    const relevant = rows.filter(
      (row) =>
        sameHandle(row.handle, recipient) &&
        isRecentRow(row, startedAt) &&
        isServiceRow(row, service),
    );

    return parts.map((part) =>
      relevant.filter((row) => bodyMatches(rowBody(row), part)),
    );
  }

  function firstErrorCode(rows) {
    for (const row of rows) {
      const code = rowErrorCode(row);
      if (code !== 0) return code;
    }
    return null;
  }

  /**
   * Part 1 was handed to Messages' iMessage account. Poll up to 20 s to see
   * whether Messages marked it failed (no iMessage for this handle). A row
   * that is delivered, still pending at the deadline, or missing entirely all
   * mean "keep going on iMessage".
   */
  async function probePartOne({ recipient, part, startRow, startedAt }) {
    const deadline = Date.now() + PART_ONE_TIMEOUT_MS;
    let matching = [];

    for (;;) {
      const rows = await readOutboundRows(startRow);
      matching = rows.filter(
        (row) =>
          sameHandle(row.handle, recipient) &&
          isRecentRow(row, startedAt) &&
          isServiceRow(row, "iMessage") &&
          bodyMatches(rowBody(row), part),
      );

      const errorCode = firstErrorCode(matching);
      if (errorCode !== null) {
        return { mode: "switch-sms", errorCode, rows: matching, timedOut: false };
      }

      if (matching.some(isDeliveredRow)) {
        return { mode: "continue-imessage", delivered: true, rows: matching, timedOut: false };
      }

      if (Date.now() >= deadline) {
        return {
          mode: decidePartOneMode({ rows: matching }),
          rows: matching,
          timedOut: true,
        };
      }

      await sleep(PART_ONE_POLL_MS);
    }
  }

  async function confirmImessageDelivery({ recipient, parts, startRow, startedAt }) {
    const deadline = Date.now() + CONFIRM_TIMEOUT_MS;
    let graceDone = false;
    const guids = new Set();

    for (;;) {
      const rows = await readOutboundRows(startRow);
      const perPart = rowsPerPart({
        rows,
        recipient,
        parts,
        startedAt,
        service: "iMessage",
      });

      for (const row of perPart.flat()) {
        if (typeof row.guid === "string" && row.guid) guids.add(row.guid);
      }

      const errorCode = firstErrorCode(perPart.flat());
      if (errorCode !== null) {
        return { errorCode, guids: [...guids], timedOut: false };
      }

      if (perPart.every((list) => list.length > 0)) {
        // Every row must have left from the line's number under its Apple ID
        // (never the Apple ID's email or another number).
        const wrong = perPart
          .flat()
          .map((row) => sentFromLine(row, config.expectedPhone, config.expectedAppleId))
          .find((verdict) => !verdict.ok);
        if (wrong) {
          return { errorCode: null, wrongSender: wrong.reason, guids: [...guids], timedOut: false };
        }
        if (!graceDone) {
          // Give Messages a moment to flip an error code onto a fresh row.
          graceDone = true;
          await sleep(CONFIRM_GRACE_MS);
          continue;
        }
        return { errorCode: null, guids: [...guids], timedOut: false };
      }

      if (Date.now() >= deadline) {
        return { errorCode: null, guids: [...guids], timedOut: true };
      }

      await sleep(CONFIRM_POLL_MS);
    }
  }

  async function confirmSmsDelivery({ id, recipient, parts, startRow, startedAt }) {
    const deadline = Date.now() + CONFIRM_TIMEOUT_MS;
    let completeSince = null;
    const guids = new Set();

    for (;;) {
      const rows = await readOutboundRows(startRow);
      const perPart = rowsPerPart({
        rows,
        recipient,
        parts,
        startedAt,
        service: "SMS",
      });

      const matched = perPart.flat();
      for (const row of matched) {
        if (typeof row.guid === "string" && row.guid) guids.add(row.guid);
      }

      // A non-zero SMS error code is the most specific failure.
      const errorCode = firstErrorCode(matched);
      if (errorCode !== null) {
        return {
          ok: false,
          error: `not delivered (sms code ${errorCode})`,
          guids: [...guids],
        };
      }

      if (perPart.every((list) => list.length > 0)) {
        // The row must show the line's own number in account or
        // destination_caller_id. Never accept a send from another number.
        const seen = new Set();
        let unverified = false;
        for (const row of matched) {
          const key = row.guid || `row-${row.rowId}`;
          if (seen.has(key)) continue;
          seen.add(key);

          const sender = checkSmsSender({
            expectedPhone: config.expectedPhone,
            account: row.account,
            destinationCallerId: row.destinationCallerId,
          });

          if (!sender.ok && sender.reason === "unverified") {
            // No number in either field yet: Messages backfills
            // destination_caller_id on SMS rows a moment after they appear
            // (2026-12-10: rows checked instantly still had account "E:" and
            // an empty caller id, then showed the line's own number). Keep
            // polling until the confirm deadline instead of failing; a row
            // that DOES carry a different number fails below, immediately.
            unverified = true;
            continue;
          }

          if (!sender.ok) {
            logger.warn(
              `job ${shortId(id)}: SMS sender check failed (${sender.reason}); ` +
                `account/destination did not contain ${maskHandle(config.expectedPhone)}`,
            );
            return {
              ok: false,
              error: "SMS sent from wrong number",
              guids: [...guids],
            };
          }
        }

        if (unverified && Date.now() < deadline) {
          completeSince = null;
          await sleep(CONFIRM_POLL_MS);
          continue;
        }

        if (unverified) {
          completeSince = null;
          // Past the deadline with the caller id still missing: fall through
          // to the "not confirmed" return below rather than accepting it.
          if (Date.now() < deadline) {
            await sleep(CONFIRM_POLL_MS);
            continue;
          }
        } else {
          // Every part present and verified: only book it once the rows
          // have stayed error-free for the full grace window (see
          // SMS_CONFIRM_GRACE_MS). A late error code or a wrong-number
          // row appearing meanwhile fails above on the next poll.
          if (completeSince === null) completeSince = Date.now();
          if (Date.now() - completeSince >= SMS_CONFIRM_GRACE_MS) {
            return { ok: true, guids: [...guids] };
          }
          if (Date.now() < deadline) {
            await sleep(CONFIRM_POLL_MS);
            continue;
          }
          // Past the deadline inside the grace window: fall through to
          // the "not confirmed" return below rather than accepting it.
        }
      } else {
        completeSince = null;
      }

      if (Date.now() >= deadline) {
        return {
          ok: false,
          // Deliberately not "not delivered": a missing confirmation is a
          // Mac/forwarding problem, not a recipient miss.
          error: "SMS send not confirmed in chat.db",
          guids: [...guids],
          timedOut: true,
        };
      }

      await sleep(CONFIRM_POLL_MS);
    }
  }

  async function sendJobViaSms({ id, recipient, parts, delays, startRow, startedAt }) {
    let smsAccounts = 0;
    try {
      smsAccounts = await getSmsAccountCount();
    } catch (err) {
      logger.warn(
        `job ${shortId(id)}: SMS account check failed — ${sanitizeMessage(err?.message || err, 300)}`,
      );
    }

    if (smsAccounts <= 0) {
      logger.warn(`job ${shortId(id)}: no SMS account; Text Message Forwarding is off`);
      await deliverResult({
        id,
        ok: false,
        error: "not delivered (no iMessage, SMS forwarding off)",
        service: "SMS",
      });
      return null;
    }

    // Resend every part, including part 1, now that there is no iMessage path.
    let sentParts = 0;
    for (let index = 0; index < parts.length; index += 1) {
      if (stopped) {
        logger.warn(
          `job ${shortId(id)}: stopping before SMS part ${index + 1}/${parts.length}`,
        );
        return null;
      }

      if (index > 0) {
        const gap = await waitBeforePart({
          delayMs: delays?.[index] ?? betweenPartPauseMs(),
          startRow,
          recipient,
          onError: (err) => logChatError(err),
        });
        if (gap.interrupted) {
          logger.warn(
            `job ${shortId(id)}: recipient replied; stopping before SMS part ${index + 1}/${parts.length}`,
          );
          break;
        }
      }

      try {
        await sendSms(parts[index], recipient);
        sentParts = index + 1;
        logger.info(`job ${shortId(id)}: part ${index + 1}/${parts.length} sent via SMS`);
      } catch (err) {
        const detail = sanitizeMessage(err?.message || err, 300) || "osascript failed";
        logger.error(
          `job ${shortId(id)}: SMS part ${index + 1}/${parts.length} failed — ${detail}`,
        );
        await deliverResult({ id, ok: false, error: detail, service: "SMS" });
        return null;
      }
    }

    const interrupted = sentParts < parts.length;
    logger.info(
      `job ${shortId(id)}: sent via SMS, waiting up to ${Math.round(
        CONFIRM_TIMEOUT_MS / 1000,
      )}s for chat.db confirmation`,
    );
    const confirmation = await confirmSmsDelivery({
      id,
      recipient,
      parts: parts.slice(0, sentParts),
      startRow,
      startedAt,
    });

    if (!confirmation.ok) {
      // Even when interrupted, an unconfirmed SMS (possibly from the wrong
      // number) is reported as the failure it is: that check is what pauses a
      // misconfigured line. "SMS send not confirmed" is never retried.
      logger.warn(`job ${shortId(id)}: ${confirmation.error}`);
      await deliverResult({
        id,
        ok: false,
        error: confirmation.error,
        service: "SMS",
      });
      return null;
    }

    return interrupted
      ? { guids: confirmation.guids, interrupted: true, sentParts }
      : { guids: confirmation.guids };
  }

  /**
   * Send parts 2..n on iMessage and confirm every part. Returns the guids it
   * confirmed — with `interrupted`/`sentParts` when the recipient replied
   * mid-job — or null after delivering a failure result (the text never fully
   * went, so nothing is partial).
   */
  async function sendJobViaImessage({ id, recipient, parts, delays, startRow, startedAt }) {
    // Part 1 is already out. Remaining parts keep using iMessage.
    let sentParts = 1;

    for (let index = 1; index < parts.length; index += 1) {
      if (stopped) {
        logger.warn(`job ${shortId(id)}: stopping before part ${index + 1}/${parts.length}`);
        return null;
      }

      const gap = await waitBeforePart({
        delayMs: delays?.[index] ?? betweenPartPauseMs(),
        startRow,
        recipient,
        onError: (err) => logChatError(err),
      });
      if (gap.interrupted) {
        logger.warn(
          `job ${shortId(id)}: recipient replied; stopping before part ${index + 1}/${parts.length}`,
        );
        break;
      }

      try {
        await sendImessage(parts[index], recipient);
        sentParts = index + 1;
        logger.info(`job ${shortId(id)}: part ${index + 1}/${parts.length} sent via iMessage`);
      } catch (err) {
        const detail = sanitizeMessage(err?.message || err, 300) || "osascript failed";
        logger.error(
          `job ${shortId(id)}: part ${index + 1}/${parts.length} iMessage failed — ${detail}`,
        );
        await deliverResult({ id, ok: false, error: detail, service: "iMessage" });
        return null;
      }
    }

    const interrupted = sentParts < parts.length;
    logger.info(
      `job ${shortId(id)}: waiting up to ${Math.round(
        CONFIRM_TIMEOUT_MS / 1000,
      )}s for iMessage confirmation`,
    );
    const confirmation = await confirmImessageDelivery({
      recipient,
      parts: parts.slice(0, sentParts),
      startRow,
      startedAt,
    });

    // Wrong sender wins over an interruption: it must fail (and pause the line).
    if (interrupted && !confirmation.wrongSender) {
      // A reply is real contact: the interrupted result is a success (never
      // retried) even if chat.db does not confirm every sent part. Keep a
      // confirmation problem in the log rather than losing the interruption.
      if (confirmation.errorCode !== null) {
        logger.warn(
          `job ${shortId(id)}: interrupted; a sent part reported code ${confirmation.errorCode}`,
        );
      }
      if (confirmation.timedOut) {
        logger.warn(
          `job ${shortId(id)}: interrupted; not every sent part showed in chat.db after ${Math.round(
            CONFIRM_TIMEOUT_MS / 1000,
          )}s`,
        );
      }
      return { guids: confirmation.guids, interrupted: true, sentParts };
    }

    if (confirmation.wrongSender) {
      logger.error(`job ${shortId(id)}: ${confirmation.wrongSender} — check Messages settings`);
      await deliverResult({ id, ok: false, error: confirmation.wrongSender, service: "iMessage" });
      return null;
    }

    if (confirmation.errorCode !== null) {
      const error = `not delivered (code ${confirmation.errorCode})`;
      logger.warn(`job ${shortId(id)}: ${error}`);
      await deliverResult({ id, ok: false, error, service: "iMessage" });
      return null;
    }

    if (confirmation.timedOut) {
      logger.warn(
        `job ${shortId(id)}: no matching iMessage outbound row in chat.db after ${Math.round(
          CONFIRM_TIMEOUT_MS / 1000,
        )}s; reporting success because AppleScript did not error`,
      );
    }

    return { guids: confirmation.guids };
  }

  /**
   * One outbound row with an attachment to this handle, created after the
   * file was handed to Messages. Apple writes that row a moment after the
   * AppleScript returns, so poll rather than assume.
   */
  async function confirmAttachmentDelivery({ recipient, service, startRow, sinceMs }) {
    const deadline = Date.now() + CONFIRM_TIMEOUT_MS;

    for (;;) {
      const rows = await readOutboundRows(startRow);
      const match = rows.find(
        (row) =>
          sameHandle(row.handle, recipient) &&
          Number(row.hasAttachments ?? 0) === 1 &&
          rowErrorCode(row) === 0 &&
          isRecentRow(row, sinceMs) &&
          (typeof row.service !== "string" ||
            row.service.trim() === "" ||
            isServiceRow(row, service)),
      );
      if (match) return { confirmed: true, row: match };

      if (Date.now() >= deadline) return { confirmed: false };
      await sleep(CONFIRM_POLL_MS);
    }
  }

  /**
   * Send the job's files after its text parts were sent and confirmed, on the
   * same service the text used.
   *
   * Every file is downloaded first, so one failed download means no file is
   * sent at all. Each send is then confirmed in chat.db; the job's temp folder
   * is always removed.
   *
   * @returns {Promise<{ok: true, guids: string[]} | {ok: false, error: string,
   *   guids: string[]}>}
   */
  async function sendJobAttachments({ id, recipient, service, attachments }) {
    const jobDir = path.join(ATTACHMENT_ROOT, sanitizeJobDirName(id));
    const guids = new Set();

    try {
      await mkdir(jobDir, { recursive: true, mode: 0o700 });

      const files = [];
      for (let index = 0; index < attachments.length; index += 1) {
        const attachment = attachments[index];
        const destination = path.join(jobDir, attachment.name);

        const download = await api.download(attachment.url, destination, {
          maxBytes: MAX_ATTACHMENT_BYTES,
        });
        if (!download.ok) {
          logger.error(
            `job ${shortId(id)}: attachment ${index + 1}/${attachments.length} download failed — ` +
              sanitizeMessage(download.error || "unknown error", 200),
          );
          return { ok: false, error: "attachment download failed", guids: [...guids] };
        }

        files.push(destination);
      }

      for (let index = 0; index < files.length; index += 1) {
        if (stopped) {
          logger.warn(
            `job ${shortId(id)}: stopping before attachment ${index + 1}/${files.length}`,
          );
          return { ok: false, error: "attachment send interrupted", guids: [...guids] };
        }

        if (index > 0) {
          await sleep(betweenPartPauseMs());
        }

        let startRow;
        try {
          startRow = await getMaxRowId();
          chatDbError = null;
        } catch (err) {
          logChatError(err);
          return {
            ok: false,
            error: "chat.db unreadable (grant Full Disk Access)",
            guids: [...guids],
          };
        }

        const sentAt = Date.now();
        try {
          await sendAttachment(files[index], recipient, service);
          logger.info(
            `job ${shortId(id)}: attachment ${index + 1}/${files.length} sent via ${service}`,
          );
        } catch (err) {
          const detail = sanitizeMessage(err?.message || err, 300) || "osascript failed";
          logger.error(
            `job ${shortId(id)}: attachment ${index + 1}/${files.length} failed — ${detail}`,
          );
          return { ok: false, error: detail, guids: [...guids] };
        }

        const confirmation = await confirmAttachmentDelivery({
          recipient,
          service,
          startRow,
          sinceMs: sentAt,
        });
        if (!confirmation.confirmed) {
          logger.warn(
            `job ${shortId(id)}: attachment ${index + 1}/${files.length} not confirmed in chat.db ` +
              `after ${Math.round(CONFIRM_TIMEOUT_MS / 1000)}s`,
          );
          return { ok: false, error: "attachment not confirmed", guids: [...guids] };
        }

        const guid = confirmation.row?.guid;
        if (typeof guid === "string" && guid) guids.add(guid);
      }

      return { ok: true, guids: [...guids] };
    } finally {
      await rm(jobDir, { recursive: true, force: true }).catch(() => {});
    }
  }

  async function handleJob(job) {
    const id = typeof job?.id === "string" ? job.id : null;
    if (!id) {
      logger.warn("next: job without an id was ignored");
      return;
    }

    if (!isValidJob(job)) {
      logger.warn(`job ${shortId(id)}: invalid payload was not sent`);
      await deliverResult({ id, ok: false, error: "invalid job payload" });
      return;
    }

    const recipient = canonicalPhone(job.to);
    const parts = job.parts;
    // Server-computed typing pauses, one per part. A bad array is ignored as a
    // whole and the bridge falls back to its own random pause.
    const delays = parseDelays(job.delays, parts.length);
    if (job.delays !== undefined && delays === null) {
      logger.warn(`job ${shortId(id)}: ignoring invalid delays`);
    }

    const parsedAttachments = parseAttachments(job.attachments, { baseUrl: config.url });
    if (!parsedAttachments.ok) {
      logger.warn(
        `job ${shortId(id)}: invalid attachments (${parsedAttachments.error}); not sending`,
      );
      await deliverResult({ id, ok: false, error: "invalid job payload" });
      return;
    }
    const attachments = parsedAttachments.attachments;

    logger.info(
      `job ${shortId(id)}: ${parts.length} part(s)` +
        (attachments.length > 0 ? `, ${attachments.length} attachment(s)` : "") +
        ` to ${maskHandle(recipient)}`,
    );

    // Re-check the account immediately before any send.
    const account = await checkAccount(config.expectedPhone, config.expectedAppleId, { verifyLatestNumber: config.verifyLatestNumber });
    if (!account.ok && isChatDbReadError(account)) {
      // chat.db busy/unreadable is a Mac hiccup, not a wrong account: don't
      // report "account check failed" (that pauses the line on the first one).
      logger.warn(`job ${shortId(id)}: account check could not read chat.db; not sending`);
      await deliverResult({ id, ok: false, error: "chat.db unreadable (grant Full Disk Access)" });
      return;
    }
    if (!account.ok) {
      logger.warn(
        `job ${shortId(id)}: account check failed (aliases=${formatAliases(account.aliases)}` +
          (account.error ? `, ${account.error}` : "") +
          "); not sending",
      );
      await deliverResult({ id, ok: false, error: "account check failed" });
      return;
    }

    // An automated cold text never goes to a number this Apple ID has ever
    // talked to, from any of its numbers (the server checks LeadFinder's
    // records; this checks the real Messages history).
    if (job.kind === "auto_cold") {
      let history = 0;
      try {
        history = await countMessagesWithPhone(recipient);
      } catch (err) {
        logChatError(err);
        await deliverResult({ id, ok: false, error: "chat.db unreadable (grant Full Disk Access)" });
        return;
      }
      if (history > 0) {
        logger.warn(`job ${shortId(id)}: ${maskHandle(recipient)} is already in Messages history; skipped`);
        await deliverResult({ id, ok: false, error: "not delivered (already in Messages history)" });
        return;
      }
    }

    if (dryRun) {
      logger.info(
        `job ${shortId(id)} (dry-run): would send ${parts.length} part(s)` +
          (attachments.length > 0
            ? ` and ${attachments.length} attachment(s) (${attachments
                .map((attachment) => attachment.name)
                .join(", ")})`
            : "") +
          "; suppressed",
      );
      return;
    }

    let startRow;
    try {
      startRow = await getMaxRowId();
      chatDbError = null;
    } catch (err) {
      logChatError(err);
      logger.warn(`job ${shortId(id)}: cannot read chat.db, not sending (delivery could not be confirmed)`);
      await deliverResult({ id, ok: false, error: "chat.db unreadable (grant Full Disk Access)" });
      return;
    }

    const startedAt = Date.now();

    // Part 1 goes over iMessage and decides the channel for the whole job.
    let refused = false;
    try {
      await sendImessage(parts[0], recipient);
      logger.info(`job ${shortId(id)}: part 1/${parts.length} sent via iMessage`);
    } catch (err) {
      refused = true;
      const detail = sanitizeMessage(err?.message || err, 300) || "osascript failed";
      logger.warn(
        `job ${shortId(id)}: part 1 iMessage refused — ${detail}; trying SMS`,
      );
    }

    let mode = "switch-sms";
    if (!refused) {
      const probe = await probePartOne({
        recipient,
        part: parts[0],
        startRow,
        startedAt,
      });
      mode = probe.mode;

      if (mode === "switch-sms") {
        logger.warn(
          `job ${shortId(id)}: part 1 iMessage not delivered (code ${probe.errorCode}); switching to SMS`,
        );
      } else if (probe.delivered) {
        logger.info(`job ${shortId(id)}: part 1 iMessage delivered; continuing on iMessage`);
      } else if (probe.timedOut) {
        logger.info(
          `job ${shortId(id)}: part 1 iMessage still pending after ${Math.round(
            PART_ONE_TIMEOUT_MS / 1000,
          )}s; continuing on iMessage`,
        );
      } else {
        logger.info(`job ${shortId(id)}: part 1 iMessage accepted; continuing on iMessage`);
      }
    }

    let textGuids = [];
    let service = null;
    let interrupted = null;

    if (mode === "switch-sms") {
      if (!config.smsFallback) {
        await deliverResult({
          id,
          ok: false,
          error: "not delivered (no iMessage; SMS off for this line)",
          service: "iMessage",
        });
        return;
      }
      const outcome = await sendJobViaSms({ id, recipient, parts, delays, startRow, startedAt });
      if (!outcome) return;
      textGuids = outcome.guids;
      service = "SMS";
      if (outcome.interrupted) interrupted = outcome;
    } else {
      const outcome = await sendJobViaImessage({ id, recipient, parts, delays, startRow, startedAt });
      if (!outcome) return;
      textGuids = outcome.guids;
      service = "iMessage";
      if (outcome.interrupted) interrupted = outcome;
    }

    if (interrupted) {
      // The recipient texted mid-job. The parts already sent are real
      // contact: report a success with the interruption, and send nothing
      // more (in particular, no attachments).
      logger.info(
        `job ${shortId(id)}: interrupted after ${interrupted.sentParts}/${parts.length} part(s)` +
          (attachments.length > 0 ? "; no attachments sent" : ""),
      );
      await deliverResult({
        id,
        ok: true,
        interrupted: true,
        sentParts: interrupted.sentParts,
        guids: textGuids,
        service,
      });
      return;
    }

    if (attachments.length === 0) {
      await deliverResult({ id, ok: true, guids: textGuids, service });
      return;
    }

    const attachmentOutcome = await sendJobAttachments({
      id,
      recipient,
      service,
      attachments,
    });

    if (!attachmentOutcome.ok) {
      // The text already went: say so, so the server does not retry it.
      await deliverResult({
        id,
        ok: false,
        error: attachmentOutcome.error,
        service,
        partial: true,
        guids: [...textGuids, ...attachmentOutcome.guids],
      });
      return;
    }

    await deliverResult({
      id,
      ok: true,
      guids: [...textGuids, ...attachmentOutcome.guids],
      service,
    });
  }

  async function heartbeatOnce() {
    if (stopped || heartbeating) return;
    heartbeating = true;

    try {
      const account = await checkAccount(config.expectedPhone, config.expectedAppleId, { verifyLatestNumber: config.verifyLatestNumber });
      await refreshChatDbStatus();

      const info = {
        version: VERSION,
        node: process.version,
        chatDbReadable: chatDbError === null && maxRowId !== null,
        maxRowId,
        phoneCount: account.aliases.length,
        aliasCount: account.aliasCount,
      };

      if (dryRun) {
        logger.info(
          `heartbeat (dry-run): would POST accountOk=${account.ok} aliases=${formatAliases(account.aliases)}` +
            (account.error ? ` error=${account.error}` : ""),
        );
        return;
      }

      // Host telemetry (disks, users, Tailscale, iPhone USB) for the line
      // detail page. Best-effort: a collection error just omits it.
      const host = await collectHostInfo().catch(() => null);
      info.host = host;

      const result = await api.post("heartbeat", {
        version: VERSION,
        aliases: account.aliases,
        // accountOk:false pauses the line until Lukas clears it; a chat.db
        // read error says nothing about the account, so don't report it as one.
        accountOk: account.ok || isChatDbReadError(account),
        info,
      });

      if (result.skipped || !result.ok) return;

      const paused = result.data?.paused === true;
      if (paused && lastPaused !== true) {
        logger.warn("heartbeat: server reports this line is paused");
      }
      lastPaused = paused;

      logger.info(
        `heartbeat: accountOk=${account.ok}, aliases=${account.aliases.length}, ` +
          `chatDb=${info.chatDbReadable ? "ok" : "unreadable"}, paused=${paused}` +
          (account.error ? `, aliasError=${account.error}` : ""),
      );
    } catch (err) {
      logger.error(`heartbeat: ${sanitizeMessage(err?.message || err)}`);
    } finally {
      heartbeating = false;
    }
  }

  async function nextOnce() {
    if (stopped || sending) return;
    sending = true;

    try {
      await flushPendingResults();

      if (dryRun) {
        logger.info("next (dry-run): would POST /api/bridge/v1/next (no job is fetched)");
        return;
      }

      const result = await api.post("next", {});
      if (result.skipped || !result.ok) return;

      const job = result.data?.job ?? null;
      if (!job) return;

      await handleJob(job);
    } catch (err) {
      logger.error(`next: ${sanitizeMessage(err?.message || err)}`);
    } finally {
      sending = false;
    }
  }

  async function ingestOnce() {
    if (stopped || ingesting) return;
    if (Date.now() < ingestCooldownUntil) return;
    ingesting = true;

    try {
      if (!(await ensureCursor())) return;

      const fromCursor = cursor;
      let uploaded = 0;
      let batches = 0;
      const maxBatches = dryRun ? 50 : MAX_BATCHES_PER_INGEST;

      while (batches < maxBatches && !stopped) {
        let rows;
        try {
          rows = await fetchRowsAfter(cursor, 200);
          if (chatDbError !== null) {
            logger.info("chat.db: readable again");
            chatDbError = null;
            lastChatErrorMessage = null;
          }
        } catch (err) {
          logChatError(err);
          return;
        }

        if (rows.length === 0) break;

        const parsed = rowsToMessages(rows);
        const lastRowId = parsed.lastRowId;
        // On a shared Apple ID (Lukas's main one) this user sees every
        // personal text. A handle is the line's once the 971 has texted it,
        // but the thread starts at that first 971 outbound: RCS replies and
        // later sends in the thread carry the 541 and must stay, while
        // Lukas's personal history before the first 971 text must not.
        let selected = parsed.messages;
        if (config.onlyLineMessages) {
          try {
            selected = await selectLineMessages(parsed.messages, {
              expectedPhone: config.expectedPhone,
            });
          } catch (err) {
            // Do not advance the cursor past rows whose cutoff we could not
            // read; the next ingest pass retries them.
            logChatError(err);
            return;
          }
        }
        const messages = selected.map(
          ({ lineCallerId: _lineCallerId, lineAccount: _lineAccount, ...message }) => message,
        );
        if (!Number.isSafeInteger(lastRowId) || lastRowId <= cursor) break;

        if (messages.length === 0) {
          // Nothing to upload (system rows / group / tapbacks) but the cursor
          // still advances past them.
          cursor = lastRowId;
          if (!dryRun) await persistCursor(statePath, cursor);
          batches += 1;
          if (rows.length < 200) break;
          continue;
        }

        if (dryRun) {
          uploaded += messages.length;
          cursor = lastRowId;
          batches += 1;
          if (rows.length < 200) break;
          continue;
        }

        const result = await api.post("messages", { messages });
        if (result.skipped) return;
        if (!result.ok) {
          if (!result.retryable && result.status) {
            // A validation/auth rejection will not fix itself by retrying every
            // 5 s, but the cursor must not advance past unstored messages.
            ingestCooldownUntil = Date.now() + 60_000;
            if (Date.now() - lastIngestRejectAt > 60_000) {
              lastIngestRejectAt = Date.now();
              logger.error(
                `ingest: server rejected batch (${result.error}) at ROWID ${cursor + 1}; not advancing, cooling down 60s`,
              );
            }
          } else {
            logger.warn(
              `ingest: batch of ${messages.length} not uploaded (${result.error || "network error"}); will retry from ROWID ${cursor + 1}`,
            );
          }
          return;
        }

        uploaded += messages.length;
        cursor = lastRowId;
        await persistCursor(statePath, cursor);
        batches += 1;
        if (rows.length < 200) break;
      }

      if (uploaded > 0) {
        logger.info(
          `ingest${dryRun ? " (dry-run)" : ""}: ${dryRun ? "would POST " : "uploaded "}${uploaded} message(s) (ROWID ${fromCursor + 1}→${cursor})`,
        );
      } else if (once && !dryRun) {
        logger.info(`ingest: no new messages (cursor ${cursor})`);
      } else if (once && dryRun) {
        logger.info(`ingest (dry-run): no new messages (would start at ROWID ${cursor})`);
      }
    } catch (err) {
      logger.error(`ingest: ${sanitizeMessage(err?.message || err)}`);
    } finally {
      ingesting = false;
    }
  }

  function schedule(name, fn, intervalMs) {
    const timer = setInterval(() => {
      if (stopped) return;
      Promise.resolve(fn()).catch((err) => {
        logger.error(`${name}: ${sanitizeMessage(err?.message || err)}`);
      });
    }, intervalMs);
    timers.push(timer);
  }

  if (once) {
    await heartbeatOnce();
    await nextOnce();
    await ingestOnce();
    logger.info("once: done");
    return 0;
  }

  // Startup pass, then the three independent loops.
  await heartbeatOnce();
  await ingestOnce();
  await nextOnce();

  schedule("heartbeat", heartbeatOnce, HEARTBEAT_MS);
  schedule("next", nextOnce, NEXT_MS);
  schedule("ingest", ingestOnce, INGEST_MS);

  await new Promise((resolve) => {
    const shutdown = (signal) => {
      if (stopped) return;
      stopped = true;
      logger.info(`received ${signal}; shutting down`);
      for (const timer of timers) clearInterval(timer);
      timers.length = 0;
      resolve();
    };
    process.once("SIGTERM", () => shutdown("SIGTERM"));
    process.once("SIGINT", () => shutdown("SIGINT"));
  });

  return 0;
}

function printHelp() {
  process.stdout.write(
    `leadfinder-bridge ${VERSION}\n\n` +
      "Usage: node bridge.mjs [options]\n\n" +
      "  --check               print accountOk, aliases, chat.db access, state and server reachability\n" +
      "  --dry-run             send nothing and POST nothing; print what would happen\n" +
      "  --once                run one pass (heartbeat, next, ingest) then exit\n" +
      "  --backfill-days N     first run only: upload the last N days instead of starting at max ROWID\n" +
      "  --config PATH         config file (default ~/.leadfinder-bridge.json)\n" +
      "  --state PATH          state file (default ~/.leadfinder-bridge-state.json)\n" +
      "  -h, --help            show this help\n\n" +
      "Config: { \"url\": \"https://...\", \"token\": \"...\", \"expectedPhone\": \"+1...\" }\n",
  );
}

function parseCli(argv) {
  const { values } = parseArgs({
    args: argv,
    options: {
      check: { type: "boolean" },
      "dry-run": { type: "boolean" },
      once: { type: "boolean" },
      "backfill-days": { type: "string" },
      config: { type: "string" },
      state: { type: "string" },
      help: { type: "boolean", short: "h" },
    },
    allowPositionals: false,
    strict: true,
  });
  return values;
}

async function main() {
  let options;
  try {
    options = parseCli(process.argv.slice(2));
  } catch (err) {
    logger.error(`bad arguments: ${sanitizeMessage(err?.message || err)}`);
    return 2;
  }

  if (options.help) {
    printHelp();
    return 0;
  }

  const configPath = path.resolve(
    options.config ??
      process.env.LEADFINDER_BRIDGE_CONFIG ??
      path.join(os.homedir(), ".leadfinder-bridge.json"),
  );
  const statePath = path.resolve(
    options.state ??
      process.env.LEADFINDER_BRIDGE_STATE ??
      path.join(os.homedir(), ".leadfinder-bridge-state.json"),
  );

  let config;
  try {
    config = await loadConfig(configPath);
  } catch (err) {
    logger.error(`config: ${sanitizeMessage(err?.message || err)} (${configPath})`);
    return 1;
  }

  let backfillDays = null;
  if (options["backfill-days"] !== undefined) {
    backfillDays = parsePositiveDays(options["backfill-days"]);
    if (backfillDays === null) {
      logger.error("--backfill-days must be an integer between 1 and 3650");
      return 2;
    }
  }

  if (options.check) {
    return runCheck({ config, configPath, statePath });
  }

  return runBridge({
    config,
    configPath,
    statePath,
    dryRun: Boolean(options["dry-run"]),
    once: Boolean(options.once),
    backfillDays,
  });
}

main()
  .then((code) => {
    process.exitCode = code;
  })
  .catch((err) => {
    logger.error(`fatal: ${sanitizeMessage(err?.stack || err?.message || err, 800)}`);
    process.exitCode = 1;
  });
