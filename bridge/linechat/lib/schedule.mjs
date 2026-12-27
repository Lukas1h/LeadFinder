// Day planning and slot picking for the linechat daemon.
// All wall-clock planning is in America/Los_Angeles.

export const TZ = "America/Los_Angeles";
export const DEFAULT_OPENERS_PER_DAY = 10;
export const DEFAULT_LINE_CHATS_PER_DAY = 3;
export const DEFAULT_OPENER_START = "09:30";
export const DEFAULT_OPENER_END = "21:00";
export const MIN_GAP_MS = 35 * 60_000;
export const DEFAULT_SLOT_GRACE_MS = 5 * 60_000;

const dayFmt = new Intl.DateTimeFormat("en-US", {
  timeZone: TZ,
  year: "numeric",
  month: "2-digit",
  day: "2-digit",
});

/** YYYY-MM-DD in the Pacific timezone. */
export function localDay(ms = Date.now(), tz = TZ) {
  const fmt =
    tz === TZ
      ? dayFmt
      : new Intl.DateTimeFormat("en-US", {
          timeZone: tz,
          year: "numeric",
          month: "2-digit",
          day: "2-digit",
        });
  const parts = fmt.formatToParts(new Date(ms));
  const get = (t) => (parts.find((p) => p.type === t) || {}).value || "";
  return `${get("year")}-${get("month")}-${get("day")}`;
}

export function parseClockMinutes(value, fallback) {
  const s = value == null ? fallback : String(value).trim();
  const m = /^(\d{1,2}):(\d{2})$/.exec(s);
  if (!m) throw new Error(`invalid clock time: ${value}`);
  const h = Number(m[1]);
  const min = Number(m[2]);
  if (h < 0 || h > 23 || min < 0 || min > 59) {
    throw new Error(`invalid clock time: ${value}`);
  }
  return h * 60 + min;
}

function tzParts(ms, tz) {
  const fmt = new Intl.DateTimeFormat("en-US", {
    timeZone: tz,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    hourCycle: "h23",
  });
  const parts = fmt.formatToParts(new Date(ms));
  const get = (t) => Number((parts.find((p) => p.type === t) || {}).value || 0);
  return {
    year: get("year"),
    month: get("month"),
    day: get("day"),
    hour: get("hour") % 24,
    minute: get("minute"),
    second: get("second"),
  };
}

/** Convert a local wall-clock time on a YYYY-MM-DD day in `tz` to UTC ms. */
export function zonedWallToUtcMs(day, minutes, tz = TZ) {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(day));
  if (!m) throw new Error(`invalid day: ${day}`);
  const y = Number(m[1]);
  const mo = Number(m[2]);
  const d = Number(m[3]);
  const h = Math.floor(minutes / 60);
  const mi = minutes % 60;
  const wallAsUtc = Date.UTC(y, mo - 1, d, h, mi, 0, 0);
  let guess = wallAsUtc;
  for (let i = 0; i < 3; i++) {
    const p = tzParts(guess, tz);
    const shownAsUtc = Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, p.second);
    const offset = shownAsUtc - guess;
    const next = wallAsUtc - offset;
    if (next === guess) break;
    guess = next;
  }
  return guess;
}

/**
 * Pick `count` random times inside [startMin, endMin] on `day`, in `tz`,
 * at least `minGapMs` apart. Returns ISO strings, oldest first.
 */
export function buildSlots({
  day,
  count,
  start = DEFAULT_OPENER_START,
  end = DEFAULT_OPENER_END,
  minGapMs = MIN_GAP_MS,
  rng = Math.random,
  tz = TZ,
}) {
  let n = Math.max(0, Math.floor(Number(count) || 0));
  if (n === 0) return [];
  const startMin = parseClockMinutes(start);
  const endMin = parseClockMinutes(end);
  const startMs = zonedWallToUtcMs(day, startMin, tz);
  const endMs = zonedWallToUtcMs(day, endMin, tz);
  const spanMs = endMs - startMs;
  if (spanMs < 0) return [];
  if (minGapMs > 0) {
    const maxCount = Math.floor(spanMs / minGapMs) + 1;
    n = Math.min(n, maxCount);
  }
  if (n <= 1) {
    const t = startMs + Math.floor(rng() * (spanMs + 1));
    return [new Date(t).toISOString()];
  }
  const slackMs = spanMs - (n - 1) * minGapMs;
  const xs = [];
  for (let i = 0; i < n; i++) xs.push(rng() * Math.max(0, slackMs));
  xs.sort((a, b) => a - b);
  const out = [];
  for (let i = 0; i < n; i++) {
    const t = Math.round(startMs + i * minGapMs + xs[i]);
    out.push(new Date(Math.min(endMs, Math.max(startMs, t))).toISOString());
  }
  return out;
}

/** Build one PT day's persisted plan: friend openers and line-chat openers. */
export function buildDayPlan({
  day,
  openersPerDay = DEFAULT_OPENERS_PER_DAY,
  lineChatsPerDay = DEFAULT_LINE_CHATS_PER_DAY,
  openerStart = DEFAULT_OPENER_START,
  openerEnd = DEFAULT_OPENER_END,
  minGapMs = MIN_GAP_MS,
  rng = Math.random,
  tz = TZ,
}) {
  return {
    day,
    friendSlots: buildSlots({
      day,
      count: openersPerDay,
      start: openerStart,
      end: openerEnd,
      minGapMs,
      rng,
      tz,
    }),
    lineChatSlots: buildSlots({
      day,
      count: lineChatsPerDay,
      start: openerStart,
      end: openerEnd,
      minGapMs,
      rng,
      tz,
    }),
  };
}

/** Reuse an existing persisted plan for the same day; otherwise create a new one. */
export function getOrCreateDayPlan(existingPlan, opts) {
  const day = opts.day;
  const valid =
    existingPlan &&
    typeof existingPlan === "object" &&
    existingPlan.day === day &&
    Array.isArray(existingPlan.friendSlots) &&
    existingPlan.friendSlots.every((s) => typeof s === "string") &&
    Array.isArray(existingPlan.lineChatSlots) &&
    existingPlan.lineChatSlots.every((s) => typeof s === "string");
  if (valid) return { plan: existingPlan, created: false };
  return { plan: buildDayPlan({ ...opts, day }), created: true };
}

/**
 * Consume slots that are due at `nowMs`.
 * Slots older than graceMs are dropped (missed while the daemon was down),
 * never bunched up. Future slots stay in the plan.
 */
export function advancePlan(plan, nowMs = Date.now(), graceMs = DEFAULT_SLOT_GRACE_MS) {
  const due = { friendSlots: [], lineChatSlots: [] };
  const dropped = { friendSlots: [], lineChatSlots: [] };
  if (!plan || typeof plan !== "object") {
    return { plan, due, dropped };
  }
  const next = { ...plan };
  for (const field of ["friendSlots", "lineChatSlots"]) {
    const list = Array.isArray(plan[field]) ? plan[field] : [];
    const remaining = [];
    for (const slot of list) {
      const t = Date.parse(slot);
      if (Number.isNaN(t)) continue;
      if (t > nowMs) {
        remaining.push(slot);
      } else if (nowMs - t <= graceMs) {
        due[field].push(slot);
      } else {
        dropped[field].push(slot);
      }
    }
    next[field] = remaining;
  }
  return { plan: next, due, dropped };
}
