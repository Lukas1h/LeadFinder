// Quiet-friend tracking: count unanswered texts (openers) sent by ANY line
// to a friend since that friend's last inbound text to ANY line.
// Replies to incoming texts never count.

export const QUIET_THRESHOLD = 2;

function ensureQuiet(state) {
  if (!state.quiet || typeof state.quiet !== "object" || Array.isArray(state.quiet)) {
    state.quiet = {};
  }
  return state.quiet;
}

function ensureEntry(state, friend) {
  const q = ensureQuiet(state);
  let e = q[friend];
  if (!e || typeof e !== "object") {
    e = { sentSinceReply: 0, lastInboundAt: null, flagged: false };
    q[friend] = e;
  }
  if (!Number.isFinite(Number(e.sentSinceReply))) e.sentSinceReply = 0;
  else e.sentSinceReply = Number(e.sentSinceReply);
  if (e.flagged !== true) e.flagged = false;
  if (e.lastInboundAt === undefined) e.lastInboundAt = null;
  return e;
}

export function getQuietEntry(state, friend) {
  return ensureEntry(state, friend);
}

/** Friend texted any line: reset the unanswered streak and re-arm flagging. */
export function recordInbound(state, friend, at = new Date().toISOString()) {
  const e = ensureEntry(state, friend);
  e.sentSinceReply = 0;
  e.lastInboundAt = at;
  e.flagged = false;
  e.lastFlagRetryAt = 0;
  return e;
}

/**
 * Record an unsolicited text (opener/intro) sent by a line to a friend.
 * Returns { entry, count, becameQuiet }.
 */
export function recordOpener(state, friend, at = new Date().toISOString(), lineId = null) {
  const e = ensureEntry(state, friend);
  e.sentSinceReply += 1;
  if (lineId) e.lastLineId = lineId;
  const becameQuiet = e.sentSinceReply >= QUIET_THRESHOLD && e.flagged !== true;
  return { entry: e, count: e.sentSinceReply, becameQuiet };
}

/** Replies don't count toward the quiet limit (called only for clarity/tracking). */
export function recordReply(state, friend) {
  return ensureEntry(state, friend);
}

export function isQuiet(state, friend) {
  return (getQuietEntry(state, friend).sentSinceReply || 0) >= QUIET_THRESHOLD;
}

export function markFlagged(state, friend) {
  const e = ensureEntry(state, friend);
  e.flagged = true;
  e.lastFlagRetryAt = 0;
  return e;
}

/** Friends currently quiet who have not been flagged for this streak yet. */
export function friendsNeedingFlag(state, nowMs = Date.now()) {
  const q = ensureQuiet(state);
  const out = [];
  for (const friend of Object.keys(q)) {
    const e = ensureEntry(state, friend);
    if (e.sentSinceReply >= QUIET_THRESHOLD && e.flagged !== true) {
      if (!e.lastFlagRetryAt || nowMs >= e.lastFlagRetryAt) out.push(friend);
    }
  }
  return out;
}

export function flagPayload(state, friend, lineId = null) {
  const e = ensureEntry(state, friend);
  return {
    handle: friend,
    lineId: lineId || e.lastLineId || null,
    reason: "no_reply",
    sentSinceReply: Math.max(QUIET_THRESHOLD, e.sentSinceReply || 0),
    lastInboundAt: e.lastInboundAt ?? null,
  };
}
