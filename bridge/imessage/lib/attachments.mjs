// Attachment plumbing for the bridge.
//
// Three concerns live here, all pure so they can be unit-tested without a Mac,
// Messages or a network:
//   - a file name that is safe to write under ~/Pictures and to hand to
//     Messages (no path separators, no traversal, capped length),
//   - the osascript argv for "send this file to that participant",
//   - validation of the `attachments` array a `next` job may carry.
//
// Messages cannot send a file from an arbitrary sandbox path, so the bridge
// downloads into ~/Pictures/LeadFinder Bridge/<jobId>/ before handing the
// absolute path to AppleScript.

import path from "node:path";

/** Server-side cap for a single attachment. */
export const MAX_ATTACHMENT_BYTES = 25 * 1024 * 1024;

/** A job may not carry an unbounded list of files. */
export const MAX_ATTACHMENTS = 10;

/** chat.db/Messages-safe file name length (well under the 255-byte limit). */
export const MAX_ATTACHMENT_NAME_LENGTH = 120;

const FALLBACK_NAME = "attachment";

/**
 * Turn an arbitrary server-provided name into one safe file name.
 *
 * Drops directories (both separators), control characters, leading dots and
 * empty names; truncates to 120 chars while keeping the extension when the
 * extension is short and plausible.
 *
 * @param {unknown} rawName
 * @returns {string}
 */
export function sanitizeAttachmentName(rawName) {
  let name = typeof rawName === "string" ? rawName : "";

  // Keep only the last path component, whichever separator the server used.
  const parts = name.replace(/\\/g, "/").split("/");
  name = parts[parts.length - 1] ?? "";

  // Control characters (incl. NUL) and anything that could still look like a
  // separator in a path join.
  name = name.replace(/[\u0000-\u001f\u007f]/g, "").replace(/[/\\]/g, "");

  // ".", "..", ".hidden" all become a normal (or fallback) name.
  name = name.replace(/^[.\s]+/, "").trim();

  if (!name) return FALLBACK_NAME;

  if (name.length > MAX_ATTACHMENT_NAME_LENGTH) {
    const dot = name.lastIndexOf(".");
    const extension =
      dot > 0 && name.length - dot <= 16 ? name.slice(dot) : "";
    const stem = extension ? name.slice(0, dot) : name;
    const room = Math.max(1, MAX_ATTACHMENT_NAME_LENGTH - extension.length);
    name = `${stem.slice(0, room)}${extension}`;
  }

  return name;
}

/**
 * Directory name for a job's temp folder. Job ids are UUIDs or integers, but
 * the value is sanitized anyway so a hostile id cannot escape ~/Pictures.
 *
 * @param {unknown} jobId
 * @returns {string}
 */
export function sanitizeJobDirName(jobId) {
  const safe = String(jobId ?? "")
    .replace(/[^A-Za-z0-9_-]/g, "")
    .slice(0, 64);
  return safe || "job";
}

/**
 * The argv handed to the fixed AppleScript (`on run argv`).
 *
 * @param {unknown} filePath absolute path of the downloaded file
 * @param {unknown} recipient phone/handle
 * @returns {[string, string]}
 * @throws when either value is unusable, so a bad path never reaches Messages
 */
export function buildAttachmentArgs(filePath, recipient) {
  if (typeof filePath !== "string" || filePath.length === 0) {
    throw new Error("missing attachment path");
  }
  if (!path.isAbsolute(filePath)) {
    throw new Error("attachment path is not absolute");
  }
  if (typeof recipient !== "string" || recipient.trim().length === 0) {
    throw new Error("missing attachment recipient");
  }
  return [filePath, recipient];
}

function sameOrigin(a, b) {
  try {
    return new URL(a).origin === new URL(b).origin;
  } catch {
    return false;
  }
}

/** `name`, or `name-2`, `name-3`… if an earlier attachment already claimed it. */
function uniqueName(name, used) {
  if (!used.has(name.toLowerCase())) {
    used.add(name.toLowerCase());
    return name;
  }

  const dot = name.lastIndexOf(".");
  const extension = dot > 0 && name.length - dot <= 16 ? name.slice(dot) : "";
  const stem = extension ? name.slice(0, dot) : name;

  for (let index = 2; index < 1000; index += 1) {
    const suffix = `-${index}`;
    const room = Math.max(1, MAX_ATTACHMENT_NAME_LENGTH - suffix.length - extension.length);
    const candidate = `${stem.slice(0, room)}${suffix}${extension}`;
    if (!used.has(candidate.toLowerCase())) {
      used.add(candidate.toLowerCase());
      return candidate;
    }
  }

  return name;
}

/**
 * Validate the `attachments` field of a `next` job.
 *
 * Each entry must be `{ url, name }` with an absolute http(s) URL on the same
 * server the bridge already reports to — the bearer token is attached to the
 * download, so it must never go to a third-party host.
 *
 * @param {unknown} raw
 * @param {{ baseUrl?: string }} [options]
 * @returns {{ ok: true, attachments: { url: string, name: string }[] } |
 *   { ok: false, error: string }}
 */
export function parseAttachments(raw, { baseUrl } = {}) {
  if (raw === undefined || raw === null) return { ok: true, attachments: [] };
  if (!Array.isArray(raw)) return { ok: false, error: "attachments is not an array" };
  if (raw.length > MAX_ATTACHMENTS) {
    return { ok: false, error: `too many attachments (max ${MAX_ATTACHMENTS})` };
  }

  const attachments = [];
  const usedNames = new Set();
  for (const item of raw) {
    if (!item || typeof item !== "object" || Array.isArray(item)) {
      return { ok: false, error: "attachment is not an object" };
    }

    let url;
    try {
      url = new URL(String(item.url ?? ""));
    } catch {
      return { ok: false, error: "attachment url is not absolute" };
    }
    if (url.protocol !== "https:" && url.protocol !== "http:") {
      return { ok: false, error: "attachment url is not http(s)" };
    }
    if (baseUrl && !sameOrigin(url.href, baseUrl)) {
      return { ok: false, error: "attachment url is not on the bridge server" };
    }

    attachments.push({
      url: url.href,
      name: uniqueName(sanitizeAttachmentName(item.name), usedNames),
    });
  }

  return { ok: true, attachments };
}
