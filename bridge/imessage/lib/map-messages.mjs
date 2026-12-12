// Pure helpers for the Bluetooth MAP bridge: parse the phone's local
// timestamps, normalise handles/recipients, build the stable guids the server
// dedupes on, and shape the message rows it validates strictly.
//
// Nothing here touches the network, a child process or the filesystem, so it is
// unit-testable on its own (see test/map.test.mjs).

import { createHash } from "node:crypto";

import { canonicalPhone } from "./accounts.mjs";

// `datetime` from mapd is the phone's local time, no zone:
// 20261211T174532. The Mac runs in the same zone, so Date's local-time
// constructor is exactly right.
const MAP_DATETIME_RE = /^(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})$/;

const MAX_LOGGED_BODY = 40;

/**
 * Parse a mapd `datetime` string as local time.
 *
 * @param {unknown} value
 * @returns {Date|null} null when the value is missing or not a real date
 *   (20261332T256199 must not roll over into January).
 */
export function parseMapDatetime(value) {
  const match = MAP_DATETIME_RE.exec(String(value ?? "").trim());
  if (!match) return null;

  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const hour = Number(match[4]);
  const minute = Number(match[5]);
  const second = Number(match[6]);

  const date = new Date(year, month - 1, day, hour, minute, second, 0);
  if (Number.isNaN(date.getTime())) return null;

  // A component out of range is normalised by Date (Feb 30 → Mar 2); treat
  // that as garbage rather than uploading a wrong timestamp.
  if (
    date.getFullYear() !== year ||
    date.getMonth() !== month - 1 ||
    date.getDate() !== day ||
    date.getHours() !== hour ||
    date.getMinutes() !== minute ||
    date.getSeconds() !== second
  ) {
    return null;
  }

  return date;
}

/**
 * Normalise a phone/email handle. Phones become E.164 (`+15413750022`);
 * emails are lowercased with a leading `e:` removed (MAP reports the line's
 * own email recipient that way). Anything else → null.
 *
 * @param {unknown} value
 * @returns {string|null}
 */
export function normalizeHandle(value) {
  const raw = String(value ?? "").trim();
  if (!raw) return null;

  const stripped = raw.replace(/^e:/i, "").trim();
  if (!stripped) return null;

  if (stripped.includes("@")) return stripped.toLowerCase();

  const phone = canonicalPhone(stripped);
  return phone ?? null;
}

/** The `recipient` of an inbound event is the line itself; normalise the same way. */
export const normalizeRecipient = normalizeHandle;

/**
 * Should an inbound event be dropped because its `recipient` is in
 * `ignoreRecipients`? Both sides are normalised, so "+1 (541) 375-0022" and
 * "e:Lukas@X.com" match their canonical forms.
 *
 * @param {unknown} recipient
 * @param {unknown} ignoreRecipients
 * @returns {boolean}
 */
export function isIgnoredRecipient(recipient, ignoreRecipients) {
  if (!Array.isArray(ignoreRecipients) || ignoreRecipients.length === 0) {
    return false;
  }
  const target = normalizeRecipient(recipient);
  if (!target) return false;

  return ignoreRecipients.some((entry) => {
    const other = normalizeRecipient(entry);
    return other !== null && other === target;
  });
}

/**
 * Stable guid for one inbound message. Deliberately built from the raw
 * `datetime` string (not a reparsed date) and the exact body, so a restart
 * produces the same guid and the server does not store the message twice.
 *
 * @param {{expectedPhone: string, handle: string, datetime: string, body: string}} input
 * @returns {string}
 */
export function inboundGuid({ expectedPhone, handle, datetime, body }) {
  const digest = createHash("sha1")
    .update(`${expectedPhone}|${handle}|${datetime}|${body}`)
    .digest("hex");
  return `map-in:${digest}`;
}

/** `map-out:<jobId>:<i>` — one per accepted part, i is the 0-based part index. */
export function outboundGuid(jobId, index) {
  return `map-out:${jobId}:${index}`;
}

/** One row exactly in the shape the server validates. */
export function messageRow({ guid, handle, direction, body, sentAt }) {
  return {
    guid,
    handle,
    direction,
    body,
    // MAP cannot tell iMessage from SMS, so no service is claimed.
    service: null,
    hasAttachments: false,
    sentAt,
    deliveredAt: null,
    error: 0,
  };
}

export function outboundRow({ guid, handle, body, sentAt }) {
  return messageRow({ guid, handle, direction: "out", body, sentAt });
}

/**
 * Turn a mapd `inbound` event into a message row, or null when it has no
 * usable sender. `sentAt` falls back to now only when `datetime` is
 * unparseable; the guid still uses the raw string.
 *
 * @param {{from?: string, body?: string, datetime?: string}} event
 * @param {{expectedPhone: string, now?: () => Date}} options
 */
export function buildInboundMessage(event, { expectedPhone, now = () => new Date() }) {
  const handle = normalizeHandle(event?.from);
  if (!handle) return null;

  const body = typeof event?.body === "string" ? event.body : "";
  const datetime = typeof event?.datetime === "string" ? event.datetime : "";
  const parsed = parseMapDatetime(datetime);

  return messageRow({
    guid: inboundGuid({ expectedPhone, handle, datetime, body }),
    handle,
    direction: "in",
    body,
    sentAt: (parsed ?? now()).toISOString(),
  });
}

/**
 * Log-safe body preview. Message bodies are never logged in full: at most
 * `maxLength` characters, ellipsis included.
 */
export function truncateBody(value, maxLength = MAX_LOGGED_BODY) {
  const text = String(value ?? "");
  if (maxLength <= 0) return "";
  if (text.length <= maxLength) return text;
  return `${text.slice(0, maxLength - 1)}…`;
}
