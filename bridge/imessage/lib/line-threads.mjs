// Shared-Apple-ID ingest selection.
//
// A handle belongs to the line once the 971 has texted it. The thread starts
// at that first 971 outbound: RCS can move the reply (and later sends) to the
// iPhone's other line, so those rows carry the 541 in destination_caller_id
// and must still be ingested. Personal history with the same handle *before*
// the first 971 text is not the line's and never goes to the server.

import { fetchFirstOutboundTo } from "./chatdb.mjs";

function messageTimeMs(message) {
  const iso = typeof message?.sentAt === "string" ? message.sentAt : "";
  const ms = Date.parse(iso);
  return Number.isFinite(ms) ? ms : null;
}

/**
 * Keep only messages in threads the line started, at or after the line's first
 * outbound to that handle.
 *
 * @param {Array<{ handle: string, sentAt: string }>} messages
 * @param {{ expectedPhone: string, dbPath?: string }} options
 * @returns {Promise<Array>}
 */
export async function selectLineMessages(messages, { expectedPhone, dbPath } = {}) {
  const lineDigits = String(expectedPhone ?? "").replace(/\D/g, "").slice(-10);
  if (lineDigits.length !== 10 || !Array.isArray(messages) || messages.length === 0) return [];

  const cutoffs = new Map();
  for (const handle of new Set(messages.map((message) => message.handle))) {
    // The line is a phone number. Email and short-code handles cannot be
    // matched to it (and a bad handle must not throw away the whole batch).
    const digits = String(handle ?? "").replace(/\D/g, "").slice(-10);
    if (digits.length !== 10) continue;
    const first = await fetchFirstOutboundTo(handle, expectedPhone, { dbPath });
    if (!first) continue;
    const cutoff = Number(first.dateMs);
    if (Number.isFinite(cutoff) && cutoff > 0) cutoffs.set(handle, cutoff);
  }

  return messages.filter((message) => {
    const cutoff = cutoffs.get(message.handle);
    if (cutoff === undefined) return false;
    const ms = messageTimeMs(message);
    // A missing/zero date is ambiguous; dropping it is safe, while keeping it
    // could upload personal history that happens to sit before the cutoff.
    return ms !== null && ms >= cutoff;
  });
}
