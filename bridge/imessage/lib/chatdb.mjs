// Read-only access to ~/Library/Messages/chat.db through the sqlite3 CLI.
//
// All SQL is built from validated integers (row ids / day counts); no
// untrusted string is ever interpolated. `-readonly` is passed so this
// process can never write to Messages' database.

import os from "node:os";
import path from "node:path";
import { run } from "./exec.mjs";
import { decodeAttributedBody } from "./attributed-body.mjs";
import { APPLE_EPOCH_ISO, APPLE_EPOCH_MS, appleDateToIso, appleDateToMs } from "./dates.mjs";
import { sanitizeMessage } from "./log.mjs";

export const DEFAULT_CHAT_DB = path.join(os.homedir(), "Library", "Messages", "chat.db");

function integer(value) {
  const n = Number(value);
  return Number.isSafeInteger(n) ? n : null;
}

async function sqliteJson(sql, { dbPath = DEFAULT_CHAT_DB, timeoutMs = 20_000 } = {}) {
  const result = await run(
    "/usr/bin/sqlite3",
    ["-readonly", "-json", "-cmd", ".timeout 5000", dbPath, sql],
    {
      timeoutMs,
      maxBuffer: 32 * 1024 * 1024,
    },
  );

  if (result.timedOut) throw new Error("sqlite3 timed out");
  if (result.code !== 0) {
    const detail = String(result.stderr ?? "").split("\n").map((s) => s.trim()).find(Boolean);
    throw new Error(`sqlite3 failed${detail ? `: ${sanitizeMessage(detail, 200)}` : ""}`);
  }

  const text = result.stdout.trim();
  if (!text) return [];

  let parsed;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new Error("sqlite3 returned invalid JSON");
  }
  return Array.isArray(parsed) ? parsed : [];
}

export async function getMaxRowId({ dbPath = DEFAULT_CHAT_DB } = {}) {
  const rows = await sqliteJson(
    "SELECT COALESCE(MAX(ROWID), 0) AS maxRowId FROM message;",
    { dbPath },
  );
  const value = integer(rows[0]?.maxRowId);
  return value === null ? 0 : value;
}

/** Oldest ROWID whose message date is within the last `days` days. 0 if none. */
export async function getFirstRowIdSinceDays(days, { dbPath = DEFAULT_CHAT_DB } = {}) {
  const safeDays = integer(days);
  if (safeDays === null || safeDays <= 0) throw new Error("backfill days must be a positive integer");
  const seconds = safeDays * 86_400;

  // Handles both chat.db date scales without sending a >2^53 literal from JS.
  const sql = `SELECT COALESCE(MIN(ROWID), 0) AS minRowId
FROM message
WHERE (date > 1000000000000
       AND date >= (CAST(strftime('%s','now') AS INTEGER) - 978307200 - ${seconds}) * 1000000000)
   OR (date <= 1000000000000
       AND date >= CAST(strftime('%s','now') AS INTEGER) - 978307200 - ${seconds});`;

  const rows = await sqliteJson(sql, { dbPath });
  const value = integer(rows[0]?.minRowId);
  return value === null ? 0 : value;
}

/**
 * Next 200 rows after `cursor`, ascending. Includes group-chat detection so
 * the caller can skip messages that do not belong to a 1:1 conversation.
 */
export async function fetchRowsAfter(cursor, limit = 200, { dbPath = DEFAULT_CHAT_DB } = {}) {
  const safeCursor = integer(cursor);
  const safeLimit = Math.min(200, Math.max(1, integer(limit) ?? 200));
  if (safeCursor === null || safeCursor < 0) throw new Error("invalid row cursor");

  const sql = `SELECT
  m.ROWID AS rowId,
  m.guid AS guid,
  h.id AS handle,
  m.is_from_me AS isFromMe,
  m.account AS account,
  m.destination_caller_id AS destinationCallerId,
  m.text AS text,
  hex(m.attributedBody) AS attributedBody,
  m.service AS service,
  m.cache_has_attachments AS hasAttachments,
  m.date AS date,
  m.date_delivered AS dateDelivered,
  m.error AS error,
  m.item_type AS itemType,
  m.associated_message_type AS associatedMessageType,
  EXISTS (
    SELECT 1
    FROM chat_message_join cmj
    JOIN chat c ON c.ROWID = cmj.chat_id
    WHERE cmj.message_id = m.ROWID AND c.style = 43
  ) AS isGroup
FROM message m
LEFT JOIN handle h ON m.handle_id = h.ROWID
WHERE m.ROWID > ${safeCursor}
ORDER BY m.ROWID
LIMIT ${safeLimit};`;

  return sqliteJson(sql, { dbPath });
}

/**
 * The earliest outbound row from the line to `phone`: the 971's first text to
 * that handle, which is where its thread starts. RCS can move later replies
 * and sends in that thread to the iPhone's other line, so those rows carry the
 * 541 in destination_caller_id; they are still the line's thread, but personal
 * history with the same handle before this row is not.
 *
 * The line is identified the same way as sentFromLine: a phone in
 * `account` (P:+1…, SMS) or `destination_caller_id` (iMessage/SMS). Apple ID
 * accounts (E:…) are ignored — both numbers share one Apple ID.
 *
 * @returns {Promise<{date: number, dateMs: number}|null>}
 */
export async function fetchFirstOutboundTo(phone, expectedPhone, { dbPath = DEFAULT_CHAT_DB } = {}) {
  const digits = String(phone ?? "").replace(/\D/g, "").slice(-10);
  const lineDigits = String(expectedPhone ?? "").replace(/\D/g, "").slice(-10);
  if (digits.length !== 10) throw new Error("invalid phone for outbound cutoff");
  if (lineDigits.length !== 10) throw new Error("invalid line phone for outbound cutoff");

  // chat.db stores numbers with +, spaces, dashes and dots; strip those before
  // looking for the line's digits in account / destination_caller_id.
  const accountDigits = `replace(replace(replace(replace(replace(replace(COALESCE(m.account, ''), '+', ''), '-', ''), ' ', ''), '(', ''), ')', ''), '.', '')`;
  const callerDigits = `replace(replace(replace(replace(replace(replace(COALESCE(m.destination_caller_id, ''), '+', ''), '-', ''), ' ', ''), '(', ''), ')', ''), '.', '')`;

  const rows = await sqliteJson(
    `SELECT
  m.date AS date,
  CASE WHEN m.date > 1000000000000
       THEN ${APPLE_EPOCH_MS} + m.date / 1000000
       ELSE ${APPLE_EPOCH_MS} + m.date * 1000
  END AS dateMs
FROM message m JOIN handle h ON m.handle_id = h.ROWID
WHERE m.is_from_me = 1
  AND m.date > 0
  AND substr(replace(replace(replace(replace(replace(h.id,'+',''),'-',''),' ',''),'(',''),')',''), -10) = '${digits}'
  AND (
    (m.account NOT LIKE 'E:%' AND instr(${accountDigits}, '${lineDigits}') > 0)
    OR instr(${callerDigits}, '${lineDigits}') > 0
  )
ORDER BY dateMs ASC
LIMIT 1;`,
    { dbPath },
  );
  return Array.isArray(rows) && rows.length > 0 ? rows[0] : null;
}

/**
 * How many messages this user's Messages has with `phone`, from any of the
 * Apple ID's numbers. The last line of "never text someone twice": a user on
 * Lukas's main Apple ID sees his whole personal history.
 *
 * Undelivered outbound attempts don't count. A failed iMessage/SMS from a
 * previous automated cold text (error 22, code 4) is not a conversation, so a
 * transport failure the bridge can now retry must not be mistaken for history.
 * Inbound messages and delivered outbound rows still count.
 */
export async function countMessagesWithPhone(phone, { dbPath = DEFAULT_CHAT_DB } = {}) {
  const digits = String(phone ?? "").replace(/\D/g, "").slice(-10);
  if (digits.length !== 10) throw new Error("invalid phone for history check");
  const rows = await sqliteJson(
    `SELECT count(*) AS n FROM message m JOIN handle h ON m.handle_id = h.ROWID
WHERE substr(replace(replace(replace(replace(replace(h.id,'+',''),'-',''),' ',''),'(',''),')',''), -10) = '${digits}'
  AND (m.is_from_me = 0 OR m.error = 0);`,
    { dbPath },
  );
  return Number(rows?.[0]?.n ?? 0);
}

/**
 * How many inbound rows from `phone` arrived after `cursor`. The bridge checks
 * this between the parts of a job: a text back means the recipient is at the
 * phone, so sending another part would talk over them. Read-only, same handle
 * tolerance as the other phone queries (formatting, last 10 digits).
 */
export async function countInboundAfter(cursor, phone, { dbPath = DEFAULT_CHAT_DB } = {}) {
  const safeCursor = integer(cursor);
  const digits = String(phone ?? "").replace(/\D/g, "").slice(-10);
  if (safeCursor === null || safeCursor < 0) throw new Error("invalid row cursor");
  if (digits.length !== 10) throw new Error("invalid phone for inbound check");

  const rows = await sqliteJson(
    `SELECT count(*) AS n FROM message m JOIN handle h ON m.handle_id = h.ROWID
WHERE m.ROWID > ${safeCursor}
  AND m.is_from_me = 0
  AND substr(replace(replace(replace(replace(replace(h.id,'+',''),'-',''),' ',''),'(',''),')',''), -10) = '${digits}';`,
    { dbPath },
  );
  return Number(rows?.[0]?.n ?? 0);
}

/**
 * Who the newest outbound message went out as: its Apple ID (`account`, e.g.
 * "E:name@icloud.com") and sending number (`destination_caller_id`). null when
 * this user has never sent anything. Newest by date, not ROWID: rows synced
 * in later from iCloud get high ROWIDs (2026-12-09: a Dec 7 row paused the 916).
 */
export async function fetchLatestOutboundIdentity({ dbPath = DEFAULT_CHAT_DB } = {}) {
  const rows = await sqliteJson(
    `SELECT m.ROWID AS rowId, m.service AS service, m.account AS account,
  m.destination_caller_id AS destinationCallerId
FROM message m
WHERE m.is_from_me = 1 AND m.item_type = 0
ORDER BY m.date DESC, m.ROWID DESC
LIMIT 1;`,
    { dbPath },
  );
  return Array.isArray(rows) && rows.length > 0 ? rows[0] : null;
}

/** Recent outbound rows after `cursor`, newest first, for delivery checks. */
export async function fetchOutboundAfter(cursor, limit = 2000, { dbPath = DEFAULT_CHAT_DB } = {}) {
  const safeCursor = integer(cursor);
  const safeLimit = Math.min(5000, Math.max(1, integer(limit) ?? 2000));
  if (safeCursor === null || safeCursor < 0) throw new Error("invalid row cursor");

  const sql = `SELECT
  m.ROWID AS rowId,
  m.guid AS guid,
  h.id AS handle,
  m.text AS text,
  hex(m.attributedBody) AS attributedBody,
  m.service AS service,
  m.account AS account,
  m.destination_caller_id AS destinationCallerId,
  m.cache_has_attachments AS hasAttachments,
  m.error AS error,
  m.date AS date,
  m.date_delivered AS dateDelivered
FROM message m
LEFT JOIN handle h ON m.handle_id = h.ROWID
WHERE m.ROWID > ${safeCursor} AND m.is_from_me = 1
ORDER BY m.ROWID DESC
LIMIT ${safeLimit};`;

  return sqliteJson(sql, { dbPath });
}

/**
 * A few recent rows that carry an attributedBody, for the --check decoder
 * sanity count. Callers must only print aggregate numbers, never bodies.
 */
export async function sampleAttributedBodies(limit = 25, { dbPath = DEFAULT_CHAT_DB } = {}) {
  const safeLimit = Math.min(100, Math.max(1, integer(limit) ?? 25));
  const sql = `SELECT
  m.ROWID AS rowId,
  m.text AS text,
  hex(m.attributedBody) AS attributedBody
FROM message m
WHERE m.attributedBody IS NOT NULL AND length(m.attributedBody) > 0
ORDER BY m.ROWID DESC
LIMIT ${safeLimit};`;
  return sqliteJson(sql, { dbPath });
}

export function rowBody(row) {
  let body = typeof row?.text === "string" ? row.text : null;

  if (body === null || body === "") {
    const decoded = decodeAttributedBody(row?.attributedBody);
    if (decoded !== null) body = decoded;
  }

  return body ?? "";
}

function rowToMessage(row) {
  if (!row || typeof row !== "object") return null;

  // Group renames, joiner events, etc.
  if (Number(row.itemType ?? 0) !== 0) return null;

  // Tapbacks / reactions (and their removals).
  if (Number(row.associatedMessageType ?? 0) !== 0) return null;

  // Group chats: chat.style 43 is a group conversation. Also catches rows
  // where Messages left handle_id NULL for a group.
  if (Number(row.isGroup ?? 0) === 1) return null;

  const handle = typeof row.handle === "string" ? row.handle.trim() : "";
  if (!handle) return null;

  const guid = typeof row.guid === "string" ? row.guid.trim() : "";
  if (!guid) return null;

  const errorCode = Number(row.error ?? 0);

  return {
    guid,
    handle,
    lineCallerId: typeof row.destinationCallerId === "string" ? row.destinationCallerId : null,
    lineAccount: typeof row.account === "string" ? row.account : null,
    direction: Number(row.isFromMe) === 1 ? "out" : "in",
    body: rowBody(row),
    service: typeof row.service === "string" && row.service ? row.service : null,
    hasAttachments: Number(row.hasAttachments ?? 0) !== 0,
    // A real message always has a date; the epoch fallback only keeps the
    // protocol's NOT NULL contract for a corrupt row.
    sentAt: appleDateToIso(row.date) ?? APPLE_EPOCH_ISO,
    deliveredAt: appleDateToIso(row.dateDelivered),
    error: Number.isInteger(errorCode) ? errorCode : 0,
  };
}

/**
 * Convert raw rows to bridge `messages` payloads, skipping rows that must not
 * be uploaded. `lastRowId` covers every row seen, including skipped ones, so
 * the caller can advance its cursor past them.
 */
export function rowsToMessages(rows) {
  const messages = [];
  let lastRowId = 0;

  for (const row of rows) {
    const rowId = integer(row?.rowId);
    if (rowId === null || rowId < 0) continue;
    if (rowId > lastRowId) lastRowId = rowId;

    const message = rowToMessage(row);
    if (message) messages.push(message);
  }

  return { messages, lastRowId };
}

/** Tolerant phone/email handle comparison (formatted vs E.164). */
export function sameHandle(a, b) {
  const left = String(a ?? "").trim();
  const right = String(b ?? "").trim();
  if (!left || !right) return false;

  const leftDigits = left.replace(/\D/g, "");
  const rightDigits = right.replace(/\D/g, "");

  if (leftDigits.length >= 7 && rightDigits.length >= 7) {
    if (leftDigits === rightDigits) return true;
    if (
      leftDigits.length >= 10 &&
      rightDigits.length >= 10 &&
      leftDigits.slice(-10) === rightDigits.slice(-10)
    ) {
      return true;
    }
    return false;
  }

  return left.toLowerCase() === right.toLowerCase();
}

/** Does `row.date` fall inside the delivery window starting at `startedAtMs`? */
export function isRecentRow(row, startedAtMs, slackMs = 120_000) {
  const ms = appleDateToMs(row?.date);
  if (ms === null) return true; // no usable date: the ROWID bound is the guard
  return ms >= startedAtMs - slackMs;
}
