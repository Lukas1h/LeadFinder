// Read the Messages account's selected aliases and decide whether this Mac is
// signed in as the expected line.
//
// Two independent readers are used:
//   1. `defaults export com.apple.madrid -` + `plutil -convert json` (robust)
//   2. `defaults read com.apple.madrid IMD-IDS-Aliases` (old-style plist text)
//
// accountOk is true only when selectedAliases contains exactly one phone
// number and that number is the configured one. Extra phone aliases mean the
// Mac could send from the wrong number, so we refuse to send.

import { run } from "./exec.mjs";
import { sanitizeMessage } from "./log.mjs";
import { fetchLatestOutboundIdentity } from "./chatdb.mjs";

export function canonicalPhone(value) {
  const digits = String(value ?? "").replace(/\D/g, "");
  if (!digits) return null;
  if (digits.length === 10) return `+1${digits}`;
  if (digits.length === 11 && digits.startsWith("1")) return `+${digits}`;
  if (digits.length >= 7 && digits.length <= 15) return `+${digits}`;
  return null;
}

function findKeyDeep(value, key, depth = 0) {
  if (!value || typeof value !== "object" || depth > 8) return undefined;
  if (!Array.isArray(value) && Object.prototype.hasOwnProperty.call(value, key)) {
    return value[key];
  }
  const children = Array.isArray(value) ? value : Object.values(value);
  for (const child of children) {
    const found = findKeyDeep(child, key, depth + 1);
    if (found !== undefined) return found;
  }
  return undefined;
}

function aliasListFrom(value) {
  if (typeof value === "string") {
    return value
      .split(/[,\n]/)
      .map((part) => part.trim())
      .filter(Boolean);
  }
  if (Array.isArray(value)) {
    return value.filter((item) => typeof item === "string" && item.trim());
  }
  if (value && typeof value === "object") {
    const values = Object.values(value).filter(
      (item) => typeof item === "string" && item.trim(),
    );
    if (values.length > 0) return values;
    return Object.keys(value).filter(Boolean);
  }
  return [];
}

function unescapePlistString(value) {
  return value
    .replace(/\\"/g, '"')
    .replace(/\\n/g, "\n")
    .replace(/\\t/g, "\t")
    .replace(/\\\\/g, "\\");
}

function parseSelectedAliasesText(text) {
  const block = String(text ?? "").match(
    /selectedAliases\s*=\s*\(([\s\S]*?)\)\s*;/,
  );

  if (block) {
    const quoted = [...block[1].matchAll(/"((?:[^"\\]|\\.)*)"/g)].map((match) =>
      unescapePlistString(match[1]),
    );
    if (quoted.length > 0) return quoted;

    return block[1]
      .split("\n")
      .map((line) => line.trim().replace(/,$/, "").trim())
      .filter(Boolean)
      .filter((line) => line !== "(" && line !== ")");
  }

  // Single-string form: selectedAliases = "+19168204640";
  const single = String(text ?? "").match(
    /selectedAliases\s*=\s*"((?:[^"\\]|\\.)*)"\s*;/,
  );
  if (single) return [unescapePlistString(single[1])];

  throw new Error("selectedAliases not found");
}

async function viaPlutil() {
  const exported = await run("/usr/bin/defaults", ["export", "com.apple.madrid", "-"], {
    timeoutMs: 10_000,
  });
  if (exported.timedOut) throw new Error("defaults export timed out");
  if (exported.code !== 0) {
    throw new Error(`defaults export exited with ${exported.code}`);
  }

  const converted = await run(
    "/usr/bin/plutil",
    ["-convert", "json", "-o", "-", "-"],
    { input: exported.stdout, timeoutMs: 10_000 },
  );
  if (converted.timedOut) throw new Error("plutil timed out");
  if (converted.code !== 0) {
    throw new Error(`plutil exited with ${converted.code}`);
  }

  const tree = JSON.parse(converted.stdout);
  const selected = findKeyDeep(tree, "selectedAliases");
  if (selected === undefined) throw new Error("selectedAliases not found");

  const aliases = aliasListFrom(selected);
  if (aliases.length === 0) throw new Error("selectedAliases is empty");
  return aliases;
}

async function viaDefaultsText() {
  const result = await run(
    "/usr/bin/defaults",
    ["read", "com.apple.madrid", "IMD-IDS-Aliases"],
    { timeoutMs: 10_000 },
  );
  if (result.timedOut) throw new Error("defaults read timed out");
  if (result.code !== 0) {
    throw new Error(`defaults read exited with ${result.code}`);
  }
  return parseSelectedAliasesText(result.stdout);
}

/** @returns {Promise<string[]>} every selected alias (phones and emails). */
export async function readMessageAliases() {
  const errors = [];

  try {
    return await viaPlutil();
  } catch (err) {
    errors.push(`plutil: ${sanitizeMessage(err?.message || err)}`);
  }

  try {
    return await viaDefaultsText();
  } catch (err) {
    errors.push(`defaults: ${sanitizeMessage(err?.message || err)}`);
  }

  throw new Error(errors.join("; ") || "could not read aliases");
}

/**
 * Is this Mac user sending as the line? On current macOS the alias list
 * (com.apple.madrid IMD-IDS-Aliases) is no longer in the user's defaults, so
 * this reads chat.db instead: the newest outbound message must have gone out
 * from `expectedPhone` (destination_caller_id) and, when `expectedAppleId` is
 * set, under that Apple ID (account "E:<apple id>"). A user that has never
 * sent anything passes — the first send is then verified row by row
 * (sentFromLine) and a mismatch pauses the line.
 *
 * @returns {Promise<{ok: boolean, aliases: string[], aliasCount: number, error: string|null}>}
 *   aliases = the sending number seen on the newest outbound row (if any).
 */
export async function checkAccount(expectedPhone, expectedAppleId = null, { verifyLatestNumber = true } = {}) {
  const expected = canonicalPhone(expectedPhone);
  if (!expected) return { ok: false, aliases: [], aliasCount: 0, error: "expectedPhone invalid" };
  let row;
  try {
    row = await fetchLatestOutboundIdentity();
  } catch (err) {
    return { ok: false, aliases: [], aliasCount: 0, error: `chat.db: ${sanitizeMessage(err?.message || err)}` };
  }
  if (!row) return { ok: true, aliases: [], aliasCount: 0, error: null };

  // Shared Apple ID: Lukas's personal texts from another number sync in, so
  // only the Apple ID is judged here; each send is verified on its own.
  const verdict = verifyLatestNumber
    ? sentFromLine(row, expected, expectedAppleId)
    : appleIdOnly(row, expectedAppleId);
  const seen = canonicalPhone(String(row.destinationCallerId ?? "").replace(/^(?:P|E|tel):/i, ""));
  return {
    ok: verdict.ok,
    aliases: seen ? [seen] : [],
    aliasCount: 1,
    error: verdict.ok ? null : verdict.reason,
  };
}

function appleIdOnly(row, expectedAppleId) {
  if (!expectedAppleId) return { ok: true, reason: "verified" };
  const m = /^E:(.+)$/i.exec(String(row?.account ?? "").trim());
  if (m && m[1].trim().toLowerCase() !== String(expectedAppleId).trim().toLowerCase()) {
    return { ok: false, reason: "signed into the wrong Apple ID" };
  }
  return { ok: true, reason: "verified" };
}

/**
 * One outbound chat.db row: did it leave as the line? iMessage rows carry the
 * sending number in destination_caller_id and the Apple ID in account; SMS
 * rows carry the phone ("P:+1…") in account and/or destination_caller_id.
 */
export function sentFromLine(row, expectedPhone, expectedAppleId = null) {
  const expectedDigits = String(expectedPhone ?? "").replace(/\D/g, "").slice(-10);
  const fields = [row?.account, row?.destinationCallerId].map((v) => String(v ?? ""));
  const phoneDigits = fields
    .map((f) => f.replace(/^(?:P|E|tel):/i, "").trim())
    .filter((f) => /^[+\d\s().-]+$/.test(f))
    .map((f) => f.replace(/\D/g, "").slice(-10))
    .filter((d) => d.length === 10);
  if (!phoneDigits.includes(expectedDigits)) {
    return { ok: false, reason: "sent from wrong number" };
  }
  if (expectedAppleId) {
    const account = String(row?.account ?? "");
    const m = /^E:(.+)$/i.exec(account.trim());
    if (m && m[1].trim().toLowerCase() !== String(expectedAppleId).trim().toLowerCase()) {
      return { ok: false, reason: "signed into the wrong Apple ID" };
    }
  }
  return { ok: true, reason: "verified" };
}
