#!/usr/bin/env node
// LeadFinder Bluetooth MAP bridge.
//
// Runs on the Mac that owns one line. Instead of driving Messages directly, a
// `mapd` helper (Swift) talks to the line's iPhone over Bluetooth MAP; this
// process spawns one mapd child, turns its events into LeadFinder `messages`,
// and sends `next` jobs back through it.
//
// Outbound HTTPS only:
//   - every 60 s: heartbeat (accountOk is always true; the server pauses on a
//     false value and a Bluetooth drop must not pause the line)
//   - every  3 s: next job, one at a time, only while the phone is connected
//   - every  2 s: flush queued message rows (inbound from the phone, outbound
//     parts mapd accepted)
//
// Hard rules enforced here: message text is never logged (at most 40 chars),
// phone numbers are masked in logs, a failed part after part 1 reports
// ok+interrupted instead of retrying text that already went, results are never
// lost, and `--dry-run` never posts results/messages or asks mapd to send.
//
// Reuses lib/api.mjs, lib/log.mjs, lib/delays.mjs, lib/accounts.mjs and
// lib/host.mjs from the AppleScript bridge.

import { execFile } from "node:child_process";
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { parseArgs } from "node:util";

import { canonicalPhone } from "./lib/accounts.mjs";
import { ApiClient } from "./lib/api.mjs";
import { parseDelays } from "./lib/delays.mjs";
import { collectHostInfo } from "./lib/host.mjs";
import { createLogger, maskHandle, sanitizeMessage } from "./lib/log.mjs";
import { MapClient } from "./lib/map-client.mjs";
import {
  buildInboundMessage,
  isIgnoredRecipient,
  normalizeHandle,
  outboundGuid,
  outboundRow,
  parseMapDatetime,
  truncateBody,
} from "./lib/map-messages.mjs";

export const MAP_BRIDGE_VERSION = "map-1.3.0";

const HEARTBEAT_MS = 60_000;
/** Hands-Free battery/signal read (`mapd --snapshot`), only while idle and connected. */
const PHONE_SNAPSHOT_MS = 5 * 60_000;
const PHONE_SNAPSHOT_TIMEOUT_MS = 25_000;
/** Disconnected this long → restart mapd (a wedged IOBluetooth process never recovers). */
const MAPD_WATCHDOG_MS = 3 * 60_000;
const NEXT_MS = 3_000;
const MESSAGES_FLUSH_MS = 2_000;
/** The phone hub reads this file; refreshed on every link change and here. */
const STATUS_WRITE_MS = 30_000;

const MAX_JOB_PARTS = 20;
const MAX_QUEUED_RESULTS = 20;
const MAX_QUEUED_MESSAGES = 2_000;
const MAX_UPLOADED_GUIDS = 5_000;
const MESSAGES_PER_POST = 200;
const MAX_TRACKED_INBOUND = 200;

const CONNECT_WAIT_MS = 20_000;
const SHUTDOWN_SEND_WAIT_MS = 30_000;
const INTERRUPT_POLL_MS = 500;
const ERROR_LOG_INTERVAL_MS = 60_000;

const BETWEEN_PART_MIN_MS = 1_500;
const BETWEEN_PART_MAX_MS = 4_000;

const logger = createLogger();

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function shortId(id) {
  return String(id ?? "").slice(0, 8);
}

function betweenPartPauseMs(random = Math.random) {
  return BETWEEN_PART_MIN_MS + Math.floor(random() * (BETWEEN_PART_MAX_MS - BETWEEN_PART_MIN_MS + 1));
}

/** `/x/.leadfinder-map-sac.json` → `/x/.leadfinder-map-sac-status.json` */
export function deriveStatusPath(configPath) {
  return /\.json$/i.test(configPath)
    ? configPath.replace(/\.json$/i, "-status.json")
    : `${configPath}-status.json`;
}

/** `.leadfinder-map-sac.json` → "sac"; anything else → null (not a line config). */
export function lineFromConfigPath(configPath) {
  const match = /^\.leadfinder-map-(.+)\.json$/i.exec(path.basename(configPath));
  return match ? match[1] : null;
}

/** JSON config for one line/phone. Clear messages, never a stack trace. */
export async function loadConfig(configPath) {
  let raw;
  try {
    raw = await readFile(configPath, "utf8");
  } catch (err) {
    if (err?.code === "ENOENT") throw new Error("config file not found");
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
  if (token.length < 32) throw new Error("config.token must be at least 32 characters");

  const expectedPhone = typeof parsed.expectedPhone === "string" ? parsed.expectedPhone.trim() : "";
  if (!canonicalPhone(expectedPhone) || !/^\+[1-9]\d{6,14}$/.test(expectedPhone)) {
    throw new Error("config.expectedPhone must be an E.164 phone number");
  }

  const btAddress = typeof parsed.btAddress === "string" ? parsed.btAddress.trim() : "";
  if (!btAddress) throw new Error("config.btAddress is missing");
  if (/\s/.test(btAddress) || btAddress.length < 6) {
    throw new Error("config.btAddress is not a Bluetooth address");
  }

  const channel = parsed.channel === undefined ? 2 : parsed.channel;
  if (!Number.isInteger(channel) || channel < 1 || channel > 30) {
    throw new Error("config.channel must be an integer between 1 and 30");
  }

  const mapdPath = typeof parsed.mapdPath === "string" ? parsed.mapdPath.trim() : "";
  if (!mapdPath) throw new Error("config.mapdPath is missing");

  let statePath;
  if (parsed.statePath !== undefined) {
    statePath = typeof parsed.statePath === "string" ? parsed.statePath.trim() : "";
    if (!statePath) throw new Error("config.statePath must be a non-empty string");
  } else {
    // /x/config.json → /x/config-state.json
    statePath = /\.json$/i.test(configPath)
      ? configPath.replace(/\.json$/i, "-state.json")
      : `${configPath}-state.json`;
  }

  // Status file for the phone hub (SPEC appendix B). Default:
  // ~/.leadfinder-map-sac.json → ~/.leadfinder-map-sac-status.json
  let statusPath;
  if (parsed.statusPath !== undefined) {
    statusPath = typeof parsed.statusPath === "string" ? parsed.statusPath.trim() : "";
    if (!statusPath) throw new Error("config.statusPath must be a non-empty string");
  } else {
    statusPath = deriveStatusPath(configPath);
  }

  // The line key also comes from the config filename; a differently named
  // file has no line and the hub shows the status without one.
  const line = lineFromConfigPath(configPath);

  const rawIgnore = parsed.ignoreRecipients === undefined ? [] : parsed.ignoreRecipients;
  if (!Array.isArray(rawIgnore) || rawIgnore.some((value) => typeof value !== "string")) {
    throw new Error("config.ignoreRecipients must be an array of strings");
  }
  const ignoreRecipients = rawIgnore.map((value) => value.trim()).filter(Boolean);

  // First run only: history the phone shows on connect (mapd's `initial`
  // events) older than this is skipped — the previous bridge already uploaded it.
  let historySince = null;
  if (parsed.historySince !== undefined) {
    const parsedDate = new Date(String(parsed.historySince));
    if (Number.isNaN(parsedDate.getTime())) throw new Error("config.historySince must be an ISO date");
    historySince = parsedDate.toISOString();
  }

  return {
    url,
    token,
    expectedPhone,
    btAddress,
    channel,
    mapdPath,
    statePath,
    statusPath,
    line,
    ignoreRecipients,
    historySince,
  };
}

/** Uploaded-inbound guids survive restarts (last MAX_UPLOADED_GUIDS). */
async function readState(statePath, log) {
  try {
    const raw = await readFile(statePath, "utf8");
    const parsed = JSON.parse(raw);
    const guids = Array.isArray(parsed?.uploadedInboundGuids)
      ? parsed.uploadedInboundGuids.filter((guid) => typeof guid === "string" && guid.length > 0)
      : [];
    const lastAliveAt =
      typeof parsed?.lastAliveAt === "string" && !Number.isNaN(new Date(parsed.lastAliveAt).getTime())
        ? parsed.lastAliveAt
        : null;
    return { existed: true, lastAliveAt, uploadedInboundGuids: guids.slice(-MAX_UPLOADED_GUIDS) };
  } catch (err) {
    if (err?.code === "ENOENT") return { existed: false, lastAliveAt: null, uploadedInboundGuids: [] };
    log.warn(`state: cannot read ${statePath} (${sanitizeMessage(err?.message || err)}); ignoring it`);
    return { existed: false, lastAliveAt: null, uploadedInboundGuids: [] };
  }
}

async function persistState(statePath, guids, log, lastAliveAt = new Date().toISOString()) {
  try {
    await mkdir(path.dirname(statePath), { recursive: true });
    const tempPath = `${statePath}.${process.pid}.tmp`;
    await writeFile(
      tempPath,
      `${JSON.stringify({ lastAliveAt, uploadedInboundGuids: guids.slice(-MAX_UPLOADED_GUIDS) })}\n`,
      { encoding: "utf8", mode: 0o600 },
    );
    await rename(tempPath, statePath);
  } catch (err) {
    log.error(`state: cannot write ${statePath} (${sanitizeMessage(err?.message || err)})`);
  }
}

/**
 * Wait `delayMs` before a part, stopping early when the recipient replies.
 * Checked once immediately and then every INTERRUPT_POLL_MS.
 *
 * @param {{delayMs: number, isInterrupted: () => boolean, sleep?: Function,
 *   pollMs?: number}} options
 * @returns {Promise<{interrupted: boolean}>}
 */
export async function waitForPart({
  delayMs,
  isInterrupted,
  sleep: sleepFn = sleep,
  pollMs = INTERRUPT_POLL_MS,
}) {
  if (isInterrupted()) return { interrupted: true };

  let remaining = Math.max(0, Math.floor(Number(delayMs) || 0));
  while (remaining > 0) {
    const chunk = Math.min(pollMs, remaining);
    await sleepFn(chunk);
    remaining -= chunk;
    if (isInterrupted()) return { interrupted: true };
  }

  return { interrupted: false };
}

/**
 * Post a job result through the ApiClient. A failure that may clear up
 * (network, 429, 5xx, auth backoff) is kept in `pendingResults`; a validation
 * rejection is logged and dropped.
 *
 * @returns {Promise<void>}
 */
export async function deliverJobResult({
  api = null,
  result,
  pendingResults = null,
  logger: log = logger,
  dryRun = false,
}) {
  if (!result || typeof result.id !== "string" || !result.id) return;

  if (dryRun) {
    log.info(
      `result (dry-run): would POST job=${shortId(result.id)} ok=${result.ok}` +
        (result.error ? ` error=${sanitizeMessage(result.error, 200)}` : ""),
    );
    return;
  }

  if (!api) return;

  const posted = await api.post("result", result);

  if (posted.ok) {
    if (result.ok) {
      log.info(
        `result: job ${shortId(result.id)} ok` +
          (result.interrupted ? ` (interrupted after ${result.sentParts} part(s))` : "") +
          ` (${result.guids?.length ?? 0} guid(s))`,
      );
    } else {
      log.warn(
        `result: job ${shortId(result.id)} failed — ${sanitizeMessage(result.error || "unknown error", 200)}`,
      );
    }
    return;
  }

  if (posted.skipped || posted.retryable) {
    if (Array.isArray(pendingResults)) {
      pendingResults.push(result);
      if (pendingResults.length > MAX_QUEUED_RESULTS) pendingResults.shift();
    }
    log.warn(
      `result: job ${shortId(result.id)} not posted (${posted.error || "backoff"}); queued for retry`,
    );
    return;
  }

  log.error(`result: job ${shortId(result.id)} rejected (${posted.error}); dropped`);
}

async function uploadRows({ api, rows, queueMessages, logger: log, dryRun }) {
  if (!rows || rows.length === 0 || dryRun) return;

  if (typeof queueMessages === "function") {
    queueMessages(rows);
    return;
  }
  if (!api) return;

  const posted = await api.post("messages", { messages: rows });
  if (!posted.ok) {
    log.warn(
      `messages: outbound row not uploaded (${posted.error || "backoff"}); not retried`,
    );
  }
}

/**
 * Run one `next` job against an injected client/api. Returns the result that
 * was (or would be) posted, so tests can assert without HTTP.
 *
 * Part 1 failure = job failed. A later part failing = ok+interrupted, because
 * the earlier parts are real contact and must not be retried. A reply from the
 * recipient while waiting between parts stops the job the same way.
 *
 * @param {object} options
 * @param {{id?: string, to?: string, parts?: string[], delays?: number[],
 *   attachments?: unknown[]}} options.job
 * @param {{connected: boolean, send: Function}} options.client
 * @param {{post: Function}|null} [options.api]
 * @param {{expectedPhone?: string}} [options.config]
 * @param {Function} [options.queueMessages]  preferred message path (bridge)
 * @param {Array} [options.pendingResults]     retry queue for failed results
 * @param {(handle: string, startedAt: number) => boolean} [options.isInterrupted]
 * @param {(handle: string) => string|null} [options.inboundHandleFor] latest MAP
 *   message handle seen from this sender, for MAP mark-read before replying
 */
export async function runJob({
  job,
  client,
  api = null,
  config = {},
  logger: log = logger,
  dryRun = false,
  now = () => new Date(),
  sleep: sleepFn = sleep,
  random = Math.random,
  isInterrupted = () => false,
  queueMessages = null,
  pendingResults = null,
  inboundHandleFor = null,
}) {
  const id = typeof job?.id === "string" && job.id.length > 0 ? job.id : null;
  if (!id) {
    log.warn("next: job without an id was ignored");
    return { result: null, guids: [] };
  }

  const recipient = typeof job.to === "string" ? canonicalPhone(job.to) : null;
  const parts = job.parts;
  const validParts =
    Array.isArray(parts) &&
    parts.length > 0 &&
    parts.length <= MAX_JOB_PARTS &&
    parts.every((part) => typeof part === "string" && part.trim().length > 0);

  if (!recipient || !validParts) {
    log.warn(`job ${shortId(id)}: invalid payload was not sent`);
    const result = { id, ok: false, error: "invalid job" };
    await deliverJobResult({ api, result, pendingResults, logger: log, dryRun });
    return { result, guids: [] };
  }

  if (Array.isArray(job.attachments) && job.attachments.length > 0) {
    log.warn(`job ${shortId(id)}: attachments are not supported over Bluetooth; not sending`);
    const result = { id, ok: false, error: "attachments not supported over Bluetooth" };
    await deliverJobResult({ api, result, pendingResults, logger: log, dryRun });
    return { result, guids: [] };
  }

  // Server-computed typing pauses, one per part. A bad array is ignored as a
  // whole and the bridge uses its own 1.5–4 s pause.
  const delays = parseDelays(job.delays, parts.length);
  if (job.delays !== undefined && delays === null) {
    log.warn(`job ${shortId(id)}: ignoring invalid delays`);
  }

  const startedAt = Date.now();
  const guids = [];
  let sentParts = 0;
  let result = null;

  log.info(`job ${shortId(id)}: ${parts.length} part(s) to ${maskHandle(recipient)}`);

  // Mark the sender's latest inbound read (MAP SetMessageStatus) so they see
  // a read receipt just before our reply lands. Best-effort: a failed
  // mark-read never blocks the send, and first-touch cold jobs have no
  // tracked inbound handle to mark.
  if (!dryRun && typeof client.markRead === "function" && typeof inboundHandleFor === "function") {
    const mapHandle = inboundHandleFor(recipient);
    if (typeof mapHandle === "string" && mapHandle) {
      const marked = await client
        .markRead(mapHandle)
        .catch((err) => ({ ok: false, error: sanitizeMessage(err?.message || err, 200) || "mark-read error" }));
      if (marked?.ok) {
        log.info(`job ${shortId(id)}: marked read (${marked.code || "ok"})`);
      } else {
        log.warn(
          `job ${shortId(id)}: mark-read failed (${sanitizeMessage(marked?.error || "unknown", 200)})`,
        );
      }
    }
  }

  for (let index = 0; index < parts.length; index += 1) {
    if (index > 0) {
      const delayMs = delays
        ? delays[index]
        : betweenPartPauseMs(random);

      const wait = await waitForPart({
        delayMs: delayMs ?? 0,
        isInterrupted: () => isInterrupted(recipient, startedAt),
        sleep: sleepFn,
      });
      if (wait.interrupted) {
        log.info(
          `job ${shortId(id)}: recipient replied; stopping before part ${index + 1}/${parts.length}`,
        );
        result = { id, ok: true, interrupted: true, sentParts, guids };
        break;
      }
    } else if (delays && delays[0] > 0) {
      // The server normally sets delays[0] = 0; honour a real value, but
      // there is nothing to interrupt before part 1.
      await sleepFn(delays[0]);
    }

    if (dryRun) {
      log.info(
        `job ${shortId(id)} (dry-run): would send part ${index + 1}/${parts.length} ` +
          `(${parts[index].length} chars) "${truncateBody(parts[index])}"`,
      );
      sentParts = index + 1;
      guids.push(outboundGuid(id, index));
      continue;
    }

    const sent = await client
      .send(recipient, parts[index])
      .catch((err) => ({ ok: false, error: sanitizeMessage(err?.message || err, 200) || "mapd error" }));

    if (!sent || sent.ok !== true) {
      const error = sent?.error || "mapd error";
      if (index === 0) {
        log.warn(
          `job ${shortId(id)}: part 1/${parts.length} failed — ${sanitizeMessage(error, 200)}`,
        );
        result = { id, ok: false, error: `send failed: ${error}` };
      } else {
        log.warn(
          `job ${shortId(id)}: part ${index + 1}/${parts.length} failed — ` +
            `${sanitizeMessage(error, 200)}; reporting interrupted after ${sentParts} part(s)`,
        );
        result = {
          id,
          ok: true,
          interrupted: true,
          sentParts,
          error: `send failed: ${error}`,
          guids,
        };
      }
      break;
    }

    sentParts = index + 1;
    const guid = outboundGuid(id, index);
    guids.push(guid);

    await uploadRows({
      api,
      rows: [
        outboundRow({
          guid,
          handle: recipient,
          body: parts[index],
          sentAt: now().toISOString(),
        }),
      ],
      queueMessages,
      logger: log,
      dryRun,
    });

    log.info(
      `job ${shortId(id)}: part ${index + 1}/${parts.length} sent` +
        (sent.handle ? ` (handle ${shortId(sent.handle)})` : ""),
    );
  }

  if (!result) {
    result = { id, ok: true, sentParts: parts.length, guids };
  }

  await deliverJobResult({ api, result, pendingResults, logger: log, dryRun });

  return { result, guids };
}

/**
 * The bridge itself. Injectable client/api keep it testable; production callers
 * use the config and defaults.
 */
export async function runBridge({
  config,
  configPath,
  statePath = config.statePath,
  dryRun = false,
  once = false,
  logger: log = logger,
  client = null,
  api = null,
}) {
  log.info(
    `leadfinder-map-bridge ${MAP_BRIDGE_VERSION} starting` +
      `${dryRun ? " (dry-run)" : ""}${once ? " (once)" : ""}`,
  );
  log.info(
    `config: ${configPath} (url=${config.url}, expectedPhone=${maskHandle(config.expectedPhone)}, ` +
      `btAddress=${config.btAddress}, channel=${config.channel}, token=set)`,
  );
  if (dryRun) {
    log.info(
      "dry-run: no result/messages will be POSTed and mapd will never be asked to send",
    );
  }

  const state = await readState(statePath, log);
  const uploadedGuids = new Set(state.uploadedInboundGuids);
  const uploadedOrder = [...state.uploadedInboundGuids];

  // History cutoff for mapd `initial` events (messages already on the phone
  // when a Bluetooth session connects). Live arrivals are never cut off.
  //  - first run (no state file): config.historySince, else "now" (skip all history)
  //  - later runs: 2 min before the last time this bridge was alive, so texts
  //    that arrived while it was down are still uploaded
  const historyCutoffMs = state.existed && state.lastAliveAt
    ? new Date(state.lastAliveAt).getTime() - 2 * 60_000
    : config.historySince
      ? new Date(config.historySince).getTime()
      : Date.now();
  log.info(`history: messages already on the phone are uploaded only if after ${new Date(historyCutoffMs).toISOString()}`);

  const queuedGuids = new Set();
  const messageQueue = [];
  const pendingResults = [];
  const recentInbound = [];
  // Latest MAP message handle per sender (from inbound events), for
  // SetMessageStatus mark-read when a reply job runs. Bounded like the rest.
  const inboundHandles = new Map();
  const MAX_TRACKED_HANDLES = 500;

  const apiClient =
    api ??
    new ApiClient({
      baseUrl: config.url,
      token: config.token,
      version: MAP_BRIDGE_VERSION,
      logger: log,
    });

  const mapClient =
    client ??
    new MapClient({
      mapdPath: config.mapdPath,
      address: config.btAddress,
      channel: config.channel,
      logger: log,
    });

  const timers = [];
  const bridgeStartedAt = new Date().toISOString();
  let stopped = false;
  let jobRunning = null;
  let heartbeating = false;
  let flushingMessages = false;
  let lastConnectedAt = null;
  let lastDisconnectError = null;
  // Bluetooth health for the /server page: when the current session started,
  // the last drop, and a short event history.
  let connectedSince = null;
  let lastDisconnectAt = null;
  const btEvents = [];
  let phoneSnapshot = null;
  // When a problem the phone reports began (null = fine), so the server's
  // 5-minute alert cron can push once per occurrence.
  let numberMismatchSince = null;
  let batteryLowSince = null;

  function recordBtEvent(connected, error) {
    btEvents.push({ at: new Date().toISOString(), connected, ...(error ? { error } : {}) });
    if (btEvents.length > 50) btEvents.splice(0, btEvents.length - 50);
  }

  function bluetoothInfo() {
    const dayAgo = Date.now() - 24 * 60 * 60 * 1000;
    return {
      connected: mapClient.connected,
      connectedSince,
      lastDisconnectAt,
      lastDisconnectError,
      disconnects24h: btEvents.filter((e) => !e.connected && Date.parse(e.at) >= dayAgo).length,
      bridgeStartedAt,
      events: btEvents.slice(-20),
    };
  }
  let lastMessageErrorAt = 0;
  let lastMessageError = null;

  // Status file for the phone hub (SPEC appendix B). Rewritten atomically on
  // every connect/disconnect change and every 30 s; a failed write is only a
  // warning — the hub watches this bridge, it must never affect sending.
  const statusPath = config.statusPath ?? (configPath ? deriveStatusPath(configPath) : null);
  const statusLine = config.line ?? (configPath ? lineFromConfigPath(configPath) : null);
  let statusWriting = false;
  let statusDirty = false;

  async function writeStatusFile() {
    if (!statusPath) return;
    if (statusWriting) {
      // Coalesce: rewrite with the latest state once the current write ends.
      statusDirty = true;
      return;
    }
    statusWriting = true;
    try {
      const payload = {
        pid: process.pid,
        line: statusLine,
        updatedAt: new Date().toISOString(),
        connected: mapClient.connected,
        connectedSince,
        lastDisconnectAt,
        lastError: lastDisconnectError,
        snapshot: phoneSnapshot,
        version: MAP_BRIDGE_VERSION,
      };
      await mkdir(path.dirname(statusPath), { recursive: true });
      const tempPath = `${statusPath}.${process.pid}.tmp`;
      await writeFile(tempPath, `${JSON.stringify(payload)}\n`, { encoding: "utf8", mode: 0o600 });
      await rename(tempPath, statusPath);
    } catch (err) {
      log.warn(`status: cannot write ${statusPath} (${sanitizeMessage(err?.message || err)})`);
    } finally {
      statusWriting = false;
      if (statusDirty) {
        statusDirty = false;
        void writeStatusFile();
      }
    }
  }

  function rememberUploaded(guid) {
    if (!guid || uploadedGuids.has(guid)) return;
    uploadedGuids.add(guid);
    uploadedOrder.push(guid);
    while (uploadedOrder.length > MAX_UPLOADED_GUIDS) {
      const dropped = uploadedOrder.shift();
      uploadedGuids.delete(dropped);
    }
  }

  function trimMessageQueue() {
    if (messageQueue.length <= MAX_QUEUED_MESSAGES) return;
    let dropped = 0;
    while (messageQueue.length > MAX_QUEUED_MESSAGES) {
      const row = messageQueue.shift();
      queuedGuids.delete(row.guid);
      dropped += 1;
    }
    log.warn(`messages: queue full; dropped ${dropped} oldest message(s)`);
  }

  function enqueueMessages(rows) {
    let added = 0;
    for (const row of rows) {
      if (!row || typeof row.guid !== "string" || !row.guid) continue;
      if (queuedGuids.has(row.guid)) continue;
      if (row.direction === "in" && uploadedGuids.has(row.guid)) continue;
      messageQueue.push(row);
      queuedGuids.add(row.guid);
      added += 1;
    }
    if (added > 0) {
      trimMessageQueue();
      void flushMessages();
    }
  }

  async function flushMessages() {
    if (flushingMessages || messageQueue.length === 0) return;
    flushingMessages = true;

    try {
      while (messageQueue.length > 0) {
        const batch = messageQueue.slice(0, MESSAGES_PER_POST);

        if (dryRun) {
          log.info(`messages (dry-run): would POST ${batch.length} message row(s)`);
          messageQueue.splice(0, batch.length);
          for (const row of batch) queuedGuids.delete(row.guid);
          trimMessageQueue();
          continue;
        }

        const posted = await apiClient.post("messages", { messages: batch });

        if (posted.skipped) return;

        if (!posted.ok) {
          const text = posted.error || "network error";
          if (text !== lastMessageError || Date.now() - lastMessageErrorAt > ERROR_LOG_INTERVAL_MS) {
            log.warn(
              `messages: batch of ${batch.length} not uploaded (${text}); keeping it and retrying`,
            );
            lastMessageError = text;
            lastMessageErrorAt = Date.now();
          }
          return;
        }

        messageQueue.splice(0, batch.length);
        for (const row of batch) {
          queuedGuids.delete(row.guid);
          if (row.direction === "in") rememberUploaded(row.guid);
        }
        lastMessageError = null;
        await persistState(statePath, uploadedOrder, log);
        log.info(`messages: uploaded ${batch.length} row(s) (${messageQueue.length} left)`);
      }
    } catch (err) {
      log.error(`messages: ${sanitizeMessage(err?.message || err)}`);
    } finally {
      flushingMessages = false;
    }
  }

  async function flushPendingResults() {
    while (pendingResults.length > 0) {
      const payload = pendingResults[0];
      const posted = await apiClient.post("result", payload);

      if (posted.ok) {
        pendingResults.shift();
        log.info(`result: queued result for job ${shortId(payload.id)} posted`);
        continue;
      }
      if (posted.skipped || posted.retryable) break;

      pendingResults.shift();
      log.error(
        `result: queued result for job ${shortId(payload.id)} rejected (${posted.error}); dropped`,
      );
    }
  }

  function inboundInterrupted(handle, startedAt) {
    return recentInbound.some((entry) => entry.handle === handle && entry.at >= startedAt);
  }

  function handleInbound(event) {
    const handle = normalizeHandle(event?.from);
    if (!handle) {
      log.warn("inbound: no usable sender handle; skipped");
      return;
    }

    if (typeof event?.handle === "string" && event.handle) {
      inboundHandles.set(handle, event.handle);
      if (inboundHandles.size > MAX_TRACKED_HANDLES) {
        const oldest = inboundHandles.keys().next().value;
        if (oldest !== undefined) inboundHandles.delete(oldest);
      }
    }

    const initial = event?.initial === true;
    if (initial) {
      const at = parseMapDatetime(event?.datetime);
      if (!at || at.getTime() < historyCutoffMs) {
        log.info(`inbound: history message from ${maskHandle(handle)} before cutoff; skipped`);
        return;
      }
    } else {
      // Only live arrivals can interrupt a multi-part job: history replayed on
      // a reconnect is not the recipient replying now.
      recentInbound.push({ handle, at: Date.now() });
    }
    if (recentInbound.length > MAX_TRACKED_INBOUND) {
      recentInbound.splice(0, recentInbound.length - MAX_TRACKED_INBOUND);
    }

    if (isIgnoredRecipient(event?.recipient, config.ignoreRecipients)) {
      log.info(`inbound: dropped message to ignored recipient from ${maskHandle(handle)}`);
      return;
    }

    const row = buildInboundMessage(event, { expectedPhone: config.expectedPhone });
    if (!row) return;

    if (uploadedGuids.has(row.guid) || queuedGuids.has(row.guid)) {
      log.info(`inbound: duplicate message from ${maskHandle(handle)} skipped`);
      return;
    }

    messageQueue.push(row);
    queuedGuids.add(row.guid);
    trimMessageQueue();
    log.info(`inbound: queued message from ${maskHandle(handle)} (${row.body.length} chars)`);
    void flushMessages();
  }

  async function heartbeatOnce() {
    if (stopped || heartbeating) return;
    heartbeating = true;

    try {
      const host = await collectHostInfo().catch(() => null);

      const payload = {
        version: MAP_BRIDGE_VERSION,
        aliases: [config.expectedPhone],
        // A Bluetooth drop is not an account problem: never pause the line.
        accountOk: true,
        info: {
          transport: "bluetooth-map",
          btAddress: config.btAddress,
          phoneConnected: mapClient.connected,
          lastConnectedAt,
          lastDisconnectError,
          bluetooth: bluetoothInfo(),
          // Latest Hands-Free snapshot: battery/signal 0–5, service/roam 0/1,
          // carrier name, the phone's own number and whether it is this line.
          phone: phoneSnapshot,
          host,
        },
      };

      if (!dryRun) await persistState(statePath, uploadedOrder, log);
      const posted = await apiClient.post("heartbeat", payload);
      if (posted.skipped || !posted.ok) return;

      log.info(
        `heartbeat: phoneConnected=${payload.info.phoneConnected}, paused=${posted.data?.paused === true}`,
      );
    } catch (err) {
      log.error(`heartbeat: ${sanitizeMessage(err?.message || err)}`);
    } finally {
      heartbeating = false;
    }
  }

  async function nextOnce() {
    // Never send while the Hands-Free snapshot holds a second channel open.
    if (stopped || jobRunning || snapshotRunning) return;

    // Never claim a new job while a result is still waiting to be posted.
    if (pendingResults.length > 0) {
      await flushPendingResults();
      if (pendingResults.length > 0) return;
    }

    if (!mapClient.connected) return;

    if (dryRun) {
      log.info("next (dry-run): would POST next (no job is fetched)");
      return;
    }

    const fetched = await apiClient.post("next", {});
    if (fetched.skipped || !fetched.ok) return;

    const job = fetched.data?.job ?? null;
    if (!job) return;

    jobRunning = (async () => {
      try {
        await runJob({
          job,
          client: mapClient,
          api: apiClient,
          config,
          logger: log,
          dryRun,
          isInterrupted: inboundInterrupted,
          queueMessages: enqueueMessages,
          pendingResults,
          inboundHandleFor: (recipient) => inboundHandles.get(recipient) ?? null,
        });
      } catch (err) {
        log.error(`job: ${sanitizeMessage(err?.message || err)}`);
        const id = typeof job?.id === "string" && job.id ? job.id : null;
        if (id) {
          await deliverJobResult({
            api: apiClient,
            result: { id, ok: false, error: "bridge error" },
            pendingResults,
            logger: log,
            dryRun,
          });
        }
      } finally {
        jobRunning = null;
      }
    })();

    await jobRunning;
  }

  async function waitForConnection(timeoutMs) {
    const deadline = Date.now() + timeoutMs;
    while (!mapClient.connected && Date.now() < deadline) {
      await sleep(250);
    }
    return mapClient.connected;
  }

  function schedule(name, fn, intervalMs) {
    const timer = setInterval(() => {
      if (stopped) return;
      Promise.resolve(fn()).catch((err) => {
        log.error(`${name}: ${sanitizeMessage(err?.message || err)}`);
      });
    }, intervalMs);
    timers.push(timer);
  }

  mapClient.on("status", (status) => {
    if (status?.connected) {
      if (connectedSince === null) connectedSince = new Date().toISOString();
      lastConnectedAt = new Date().toISOString();
      lastDisconnectError = null;
      recordBtEvent(true);
      log.info("mapd: phone connected");
      void writeStatusFile();
      return;
    }
    if (typeof status?.error === "string" && status.error) {
      lastDisconnectError = sanitizeMessage(status.error, 300);
    }
    // The very first "disconnected" (before mapd ever connected) is not a drop.
    if (connectedSince !== null) {
      lastDisconnectAt = new Date().toISOString();
      recordBtEvent(false, lastDisconnectError);
    }
    connectedSince = null;
    log.warn(
      `mapd: phone disconnected${status?.error ? ` (${sanitizeMessage(status.error, 200)})` : ""}`,
    );
    void writeStatusFile();
  });

  function handlePhone(event) {
    const number = typeof event?.number === "string" ? canonicalPhone(event.number) : null;
    const num = (v) => (Number.isInteger(v) ? v : null);
    phoneSnapshot = {
      at: new Date().toISOString(),
      battery: num(event?.battery),
      signal: num(event?.signal),
      service: num(event?.service),
      roam: num(event?.roam),
      onCall: num(event?.call) === 1,
      carrier: typeof event?.carrier === "string" ? event.carrier.slice(0, 60) : null,
      number,
      numberMatches: number ? number === config.expectedPhone : null,
    };
    const nowIso = phoneSnapshot.at;
    numberMismatchSince = phoneSnapshot.numberMatches === false ? (numberMismatchSince ?? nowIso) : null;
    batteryLowSince =
      phoneSnapshot.battery !== null && phoneSnapshot.battery <= 1 ? (batteryLowSince ?? nowIso) : null;
    phoneSnapshot.numberMismatchSince = numberMismatchSince;
    phoneSnapshot.batteryLowSince = batteryLowSince;
    if (phoneSnapshot.numberMatches === false) {
      log.warn(`phone: reports number ${maskHandle(number)}, not the line's ${maskHandle(config.expectedPhone)}`);
    }
    log.info(
      `phone: battery ${phoneSnapshot.battery ?? "?"}/5, signal ${phoneSnapshot.signal ?? "?"}/5, ` +
        `carrier ${phoneSnapshot.carrier ?? "?"}`,
    );
  }
  mapClient.on("phone", handlePhone);

  let snapshotRunning = false;
  let lastSnapshotAt = 0;
  function phoneSnapshotOnce() {
    if (stopped || dryRun || snapshotRunning || jobRunning || !mapClient.connected) return;
    if (!connectedSince || Date.now() - Date.parse(connectedSince) < 20_000) return;
    if (Date.now() - lastSnapshotAt < PHONE_SNAPSHOT_MS) return;
    snapshotRunning = true;
    lastSnapshotAt = Date.now();
    execFile(
      config.mapdPath,
      ["--snapshot", "--addr", config.btAddress],
      { timeout: PHONE_SNAPSHOT_TIMEOUT_MS, maxBuffer: 64 * 1024 },
      (err, stdout) => {
        snapshotRunning = false;
        const line = String(stdout ?? "").split("\n").map((l) => l.trim()).filter(Boolean).pop();
        let event = null;
        try {
          event = line ? JSON.parse(line) : null;
        } catch {
          event = null;
        }
        if (event?.ev === "phone") handlePhone(event);
        else log.warn(`phone: snapshot unavailable${err ? ` (${sanitizeMessage(err.message, 120)})` : ""}`);
      },
    );
  }

  let disconnectedSinceMs = Date.now();
  function watchdogOnce() {
    if (stopped) return;
    if (mapClient.connected) {
      disconnectedSinceMs = null;
      return;
    }
    if (disconnectedSinceMs === null) disconnectedSinceMs = Date.now();
    if (Date.now() - disconnectedSinceMs < MAPD_WATCHDOG_MS) return;
    log.warn(`mapd: disconnected for ${Math.round((Date.now() - disconnectedSinceMs) / 60_000)} min; restarting it`);
    recordBtEvent(false, "watchdog restart");
    disconnectedSinceMs = Date.now();
    mapClient.stop();
    mapClient.start();
  }

  mapClient.on("inbound", (event) => {
    try {
      handleInbound(event);
    } catch (err) {
      log.error(`inbound: ${sanitizeMessage(err?.message || err)}`);
    }
  });

  mapClient.start();
  void writeStatusFile();

  if (once) {
    const connected = await waitForConnection(CONNECT_WAIT_MS);
    if (!connected) {
      log.warn(`once: phone did not connect within ${CONNECT_WAIT_MS / 1000}s; continuing anyway`);
    }
    await heartbeatOnce();
    await nextOnce();
    await flushMessages();
    await flushPendingResults();
    mapClient.stop();
    log.info("once: done");
    return 0;
  }

  await heartbeatOnce();
  await nextOnce();
  await flushMessages();

  schedule("heartbeat", heartbeatOnce, HEARTBEAT_MS);
  schedule("next", nextOnce, NEXT_MS);
  schedule("messages", flushMessages, MESSAGES_FLUSH_MS);
  schedule("phone", phoneSnapshotOnce, 15_000);
  schedule("watchdog", watchdogOnce, 15_000);
  schedule("status", writeStatusFile, STATUS_WRITE_MS);

  await new Promise((resolve) => {
    const shutdown = (signal) => {
      if (stopped) return;
      stopped = true;
      log.info(`received ${signal}; shutting down`);

      for (const timer of timers) clearInterval(timer);
      timers.length = 0;

      const finish = async () => {
        if (jobRunning) {
          await Promise.race([
            jobRunning.catch(() => {}),
            sleep(SHUTDOWN_SEND_WAIT_MS),
          ]);
        }
        // Let an in-flight messages upload finish before the final flush.
        const flushDeadline = Date.now() + 5_000;
        while (flushingMessages && Date.now() < flushDeadline) {
          await sleep(100);
        }
        await flushPendingResults().catch(() => {});
        await flushMessages().catch(() => {});
        mapClient.stop();
        log.info("shutdown complete");
        resolve();
      };

      void finish();
    };

    process.once("SIGTERM", () => shutdown("SIGTERM"));
    process.once("SIGINT", () => shutdown("SIGINT"));
  });

  return 0;
}

function printHelp() {
  process.stdout.write(
    `leadfinder-map-bridge ${MAP_BRIDGE_VERSION}\n\n` +
      "Usage: node map-bridge.mjs --config PATH [options]\n\n" +
      "  --config PATH   config file (required)\n" +
      "  --once          one heartbeat and one next pass after waiting up to 20 s\n" +
      "                  for the phone, then exit\n" +
      "  --dry-run       never POST result/messages and never ask mapd to send;\n" +
      "                  log what would happen\n" +
      "  -h, --help      show this help\n\n" +
      'Config: { "url": "https://...", "token": "...", "expectedPhone": "+1...",\n' +
      '          "btAddress": "E8-A7-30-12-CF-D3", "mapdPath": "/path/to/mapd" }\n' +
      '        optional: "channel" (default 2), "statePath", "statusPath", "ignoreRecipients"\n',
  );
}

function parseCli(argv) {
  const { values } = parseArgs({
    args: argv,
    options: {
      config: { type: "string" },
      once: { type: "boolean" },
      "dry-run": { type: "boolean" },
      help: { type: "boolean", short: "h" },
    },
    allowPositionals: false,
    strict: true,
  });
  return values;
}

async function main() {
  // launchd owns our stdout; if the log path disappears, don't crash on EPIPE.
  process.stdout.on("error", () => {});

  process.on("unhandledRejection", (err) => {
    logger.error(`unhandled rejection: ${sanitizeMessage(err?.message || err)}`);
  });
  process.on("uncaughtException", (err) => {
    logger.error(`uncaught exception: ${sanitizeMessage(err?.message || err)}`);
  });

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

  if (!options.config) {
    logger.error("--config PATH is required (see --help)");
    return 2;
  }

  const configPath = path.resolve(options.config);

  let config;
  try {
    config = await loadConfig(configPath);
  } catch (err) {
    logger.error(`config: ${sanitizeMessage(err?.message || err)} (${configPath})`);
    return 1;
  }

  const statePath = path.resolve(config.statePath);

  return runBridge({
    config,
    configPath,
    statePath,
    dryRun: Boolean(options["dry-run"]),
    once: Boolean(options.once),
  });
}

const entryPoint = process.argv[1];
if (entryPoint && import.meta.url === pathToFileURL(entryPoint).href) {
  main()
    .then((code) => {
      process.exitCode = code;
    })
    .catch((err) => {
      logger.error(`fatal: ${sanitizeMessage(err?.stack || err?.message || err, 800)}`);
      process.exitCode = 1;
    });
}
