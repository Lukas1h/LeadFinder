// Quiet-friend tracking per (friend, line) pair: count unanswered texts
// (openers/intros) from that line to that friend since the friend's last
// inbound text to that same line. A reply to another line does not reset it.
// Replies to incoming texts never count.

export const QUIET_THRESHOLD = 2;
const KEY_SEP = "|";

function ensureQuiet(state) {
  if (!state.quiet || typeof state.quiet !== "object" || Array.isArray(state.quiet)) {
    state.quiet = {};
  }
  // Pre-per-line state (before 2026-12-27) keyed quiet by friend only, mixing
  // every line's count together. It can't be split back per line, so drop it.
  for (const [key, entry] of Object.entries(state.quiet)) {
    if (!key.includes(KEY_SEP) || !entry || typeof entry !== "object" || Array.isArray(entry)) {
      delete state.quiet[key];
    }
  }
  return state.quiet;
}

export function quietKey(friend, lineId) {
  return `${friend}${KEY_SEP}${lineId}`;
}

function ensureEntry(state, friend, lineId) {
  if (!lineId) throw new Error("lineId is required for per-line quiet tracking");
  const q = ensureQuiet(state);
  const key = quietKey(friend, lineId);
  let e = q[key];
  if (!e || typeof e !== "object") {
    e = { friend, lineId, sentSinceReply: 0, lastInboundAt: null, flagged: false };
    q[key] = e;
  }
  if (e.friend === undefined) e.friend = friend;
  if (e.lineId === undefined) e.lineId = lineId;
  if (!Number.isFinite(Number(e.sentSinceReply))) e.sentSinceReply = 0;
  else e.sentSinceReply = Number(e.sentSinceReply);
  if (e.flagged !== true) e.flagged = false;
  if (e.lastInboundAt === undefined) e.lastInboundAt = null;
  return e;
}

export function getQuietEntry(state, friend, lineId) {
  return ensureEntry(state, friend, lineId);
}

/** Friend texted this line: reset this line's unanswered streak and re-arm flagging. */
export function recordInbound(state, friend, at = new Date().toISOString(), lineId) {
  const e = ensureEntry(state, friend, lineId);
  e.sentSinceReply = 0;
  e.lastInboundAt = at;
  e.flagged = false;
  e.lastFlagRetryAt = 0;
  return e;
}

/**
 * Record an unsolicited text (opener/intro) sent by one line to a friend.
 * Returns { entry, count, becameQuiet }.
 */
export function recordOpener(state, friend, at = new Date().toISOString(), lineId) {
  const e = ensureEntry(state, friend, lineId);
  e.sentSinceReply += 1;
  const becameQuiet = e.sentSinceReply >= QUIET_THRESHOLD && e.flagged !== true;
  return { entry: e, count: e.sentSinceReply, becameQuiet };
}

/** Replies don't count toward the quiet limit (called only for clarity/tracking). */
export function recordReply(state, friend, lineId) {
  return ensureEntry(state, friend, lineId);
}

export function isQuiet(state, friend, lineId) {
  return (getQuietEntry(state, friend, lineId).sentSinceReply || 0) >= QUIET_THRESHOLD;
}

export function markFlagged(state, friend, lineId) {
  const e = ensureEntry(state, friend, lineId);
  e.flagged = true;
  e.lastFlagRetryAt = 0;
  return e;
}

/** (friend, line) pairs currently quiet and not yet flagged for this pause. */
export function friendsNeedingFlag(state, nowMs = Date.now()) {
  const q = ensureQuiet(state);
  const out = [];
  for (const key of Object.keys(q)) {
    const sep = key.indexOf(KEY_SEP);
    const raw = q[key];
    const friend = raw && typeof raw === "object" && raw.friend !== undefined ? raw.friend : key.slice(0, sep);
    const lineId = raw && typeof raw === "object" && raw.lineId !== undefined ? raw.lineId : key.slice(sep + 1);
    const e = ensureEntry(state, friend, lineId);
    if (e.sentSinceReply >= QUIET_THRESHOLD && e.flagged !== true) {
      if (!e.lastFlagRetryAt || nowMs >= e.lastFlagRetryAt) out.push({ friend, lineId });
    }
  }
  return out;
}

export function flagPayload(state, friend, lineId) {
  const e = ensureEntry(state, friend, lineId);
  return {
    handle: friend,
    lineId,
    reason: "no_reply",
    sentSinceReply: Math.max(QUIET_THRESHOLD, e.sentSinceReply || 0),
    lastInboundAt: e.lastInboundAt ?? null,
  };
}
