/**
 * Pacing for automated cold iMessage outreach — pure functions, no database.
 *
 * The rules (exports/auto-outreach/WORKER.md, from exports/send-timing/REPORT.md):
 * a cold text is due only while `auto_send` is on, nothing paused it, the local
 * day is one of `send_days` (0 = Sunday), the local minute is inside
 * `send_start_minute`..`send_end_minute`, `next_send_at` has passed, and fewer
 * than `effective_cap` auto cold texts have gone out today (local day). The cap
 * ramps from the day `ramp_started_at` was set: 5/day for week one, 10/day for
 * week two, 20/day for week three, 30/day for week four, then `daily_cap`.
 * Week four (30/day) added 2026-12-20 to match iMessage vendor ramps
 * (exports/warmup-research/REPORT.md). New conversations are spread across the
 * day (`coldGapMs`), and the first cold text of the day waits a per-line,
 * per-day jitter after the window opens (`firstSendOffsetMinutes`). An optional
 * mid-day break (`break_start_minute`..`break_end_minute`) holds cold texts only; replies
 * and the bridge's "is it sending hours?" checks still use the plain window.
 *
 * Everything here works in the line's own `time_zone` (America/Los_Angeles by
 * default) — the server runs in UTC, and "9am" has to mean 9am where the Mac
 * is. The timezone conversion is Intl-based so there is no date library to add.
 */

import type { ImessageLine } from "@/db/schema";

/** The imessage_lines fields pacing reads. A full ImessageLine is assignable. */
export type PacingLine = Pick<
  ImessageLine,
  | "autoSend"
  | "pausedReason"
  | "dailyCap"
  | "rampStartedAt"
  | "sendDays"
  | "sendStartMinute"
  | "sendEndMinute"
  | "breakStartMinute"
  | "breakEndMinute"
  | "timeZone"
  | "minGapSeconds"
  | "maxGapSeconds"
  | "nextSendAt"
> & {
  // Optional so older callers that build a pacing shape without the new
  // column still typecheck; DB rows always carry it.
  heldUntil?: Date | null;
};

export interface LocalParts {
  /** 0 = Sunday … 6 = Saturday, in the line's time zone. */
  weekday: number;
  /** Minutes since local midnight. */
  minuteOfDay: number;
  /** Local calendar date, "YYYY-MM-DD". */
  dateKey: string;
}

const WEEKDAY_NAMES = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"] as const;

function pad2(n: number): string {
  return String(n).padStart(2, "0");
}

interface WallClock extends LocalParts {
  year: number;
  month: number;
  day: number;
  hour: number;
  minute: number;
  second: number;
}

/** The wall-clock time `date` reads as in `timeZone`. */
function wallClock(date: Date, timeZone: string): WallClock {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone,
    weekday: "short",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    hourCycle: "h23",
  }).formatToParts(date);
  const get = (type: Intl.DateTimeFormatPartTypes) => parts.find((p) => p.type === type)?.value ?? "";

  const year = Number(get("year"));
  const month = Number(get("month"));
  const day = Number(get("day"));
  // "24" shows up for midnight with some ICU versions; the day never starts at 24.
  const hour = Number(get("hour")) % 24;
  const minute = Number(get("minute"));
  const second = Number(get("second"));

  let weekday = WEEKDAY_NAMES.indexOf(get("weekday") as (typeof WEEKDAY_NAMES)[number]);
  if (weekday < 0) weekday = new Date(Date.UTC(year, month - 1, day)).getUTCDay();

  return {
    weekday,
    minuteOfDay: hour * 60 + minute,
    dateKey: `${year}-${pad2(month)}-${pad2(day)}`,
    year,
    month,
    day,
    hour,
    minute,
    second,
  };
}

export function localParts(now: Date, timeZone: string): LocalParts {
  const w = wallClock(now, timeZone);
  return { weekday: w.weekday, minuteOfDay: w.minuteOfDay, dateKey: w.dateKey };
}

/** Milliseconds `timeZone` is offset from UTC at `date` (positive west of UTC: PST = +8h). */
function offsetMs(date: Date, timeZone: string): number {
  const w = wallClock(date, timeZone);
  return Date.UTC(w.year, w.month - 1, w.day, w.hour, w.minute, w.second) - Math.floor(date.getTime() / 1000) * 1000;
}

/** A wall-clock time in `timeZone` as the UTC instant it names. */
function wallTimeToDate(
  year: number,
  month: number,
  day: number,
  hour: number,
  minute: number,
  timeZone: string
): Date {
  const guess = Date.UTC(year, month - 1, day, hour, minute);
  const first = new Date(guess - offsetMs(new Date(guess), timeZone));
  // Second pass settles the hour either side of a DST change.
  return new Date(guess - offsetMs(first, timeZone));
}

/** Midnight at the start of the local day `now` is in. */
export function startOfLocalDay(now: Date, timeZone: string): Date {
  const w = wallClock(now, timeZone);
  return wallTimeToDate(w.year, w.month, w.day, 0, 0, timeZone);
}

/** Midnight `days` calendar days after the local day containing `dayStart`. */
export function addLocalDays(dayStart: Date, days: number, timeZone: string): Date {
  const w = wallClock(dayStart, timeZone);
  const target = new Date(Date.UTC(w.year, w.month - 1, w.day + days));
  return wallTimeToDate(
    target.getUTCFullYear(),
    target.getUTCMonth() + 1,
    target.getUTCDate(),
    0,
    0,
    timeZone
  );
}

/**
 * The day's cold-text allowance: 5/day for the first 7 days of the ramp,
 * 10/day for the next 7, 20/day for the third week, 30/day for the fourth
 * week, then `dailyCap`. Week four (30/day) added 2026-12-20 to match iMessage
 * vendor ramps (exports/warmup-research/REPORT.md). Slower since 2026-12-16:
 * two new numbers were carrier-blocked within days at 25–50/day, likely from
 * the low reply rate of a fresh number's cold texts. No ramp start = already at
 * the cap.
 */
export function effectiveCap(line: PacingLine, now: Date): number {
  if (!line.rampStartedAt) return line.dailyCap;
  const days = Math.floor((now.getTime() - line.rampStartedAt.getTime()) / 86_400_000);
  if (days < 7) return Math.min(5, line.dailyCap);
  if (days < 14) return Math.min(10, line.dailyCap);
  if (days < 21) return Math.min(20, line.dailyCap);
  if (days < 28) return Math.min(30, line.dailyCap);
  return line.dailyCap;
}

/** `send_start_minute` (inclusive) up to `send_end_minute` (exclusive) on an allowed weekday. */
export function isInWindow(line: PacingLine, now: Date): boolean {
  const { weekday, minuteOfDay } = localParts(now, line.timeZone);
  return (
    line.sendDays.includes(weekday) &&
    minuteOfDay >= line.sendStartMinute &&
    minuteOfDay < line.sendEndMinute
  );
}

/** True while the line's mid-day break (cold texts only) is on, inside its send window. */
export function isInBreak(line: PacingLine, now: Date): boolean {
  if (line.breakStartMinute == null || line.breakEndMinute == null) return false;
  if (line.breakEndMinute <= line.breakStartMinute) return false;
  if (!isInWindow(line, now)) return false;
  const { minuteOfDay } = localParts(now, line.timeZone);
  return minuteOfDay >= line.breakStartMinute && minuteOfDay < line.breakEndMinute;
}

/** When today's break ends (only meaningful while `isInBreak`). */
function breakEnd(line: PacingLine, now: Date): Date {
  const w = wallClock(now, line.timeZone);
  const end = line.breakEndMinute ?? 0;
  return wallTimeToDate(w.year, w.month, w.day, Math.floor(end / 60), end % 60, line.timeZone);
}

/**
 * The next time cold texts may resume strictly after `now` — what "Sending
 * tomorrow at 9:00" (or "today at 2:00 PM" during the break) shows. Null only
 * when `send_days` allows no day at all. When the window is open right now
 * (and not on break) this returns the next allowed day's start, not `now`;
 * callers that are already inside the window shouldn't display a "next
 * window" as if they were waiting for one.
 */
export function nextWindowStart(line: PacingLine, now: Date): Date | null {
  if (isInBreak(line, now)) return breakEnd(line, now);
  return nextDayWindowStart(line, now);
}

/** The next window start strictly after `now`, ignoring the break. */
export function nextDayWindowStart(line: PacingLine, now: Date): Date | null {
  if (line.sendDays.length === 0) return null;
  const w = wallClock(now, line.timeZone);
  for (let delta = 0; delta <= 14; delta++) {
    const day = new Date(Date.UTC(w.year, w.month - 1, w.day + delta));
    const weekday = day.getUTCDay();
    if (!line.sendDays.includes(weekday)) continue;
    const candidate = wallTimeToDate(
      day.getUTCFullYear(),
      day.getUTCMonth() + 1,
      day.getUTCDate(),
      Math.floor(line.sendStartMinute / 60),
      line.sendStartMinute % 60,
      line.timeZone
    );
    if (candidate.getTime() > now.getTime()) return candidate;
  }
  return null;
}

/** A random delay between `min_gap_seconds` and `max_gap_seconds`, inclusive of the min. */
export function randomGapMs(line: PacingLine, rand: () => number = Math.random): number {
  const min = Math.max(0, line.minGapSeconds);
  const max = Math.max(min, line.maxGapSeconds);
  const r = Math.min(Math.max(rand(), 0), 0.999_999);
  return Math.round((min + r * (max - min)) * 1000);
}

/**
 * Delay before the next cold text (cold sends only; follow-ups keep
 * `randomGapMs`). Spreads the day's allowance over the whole window — vendors
 * say to spread new conversations across hours, 10–15+ min apart early in a
 * ramp — so at 5/day texts are about 42–92 min apart, while at 40/day the
 * spread shrinks and this falls back to the min/max gap columns.
 */
export function coldGapMs(line: PacingLine, now: Date, rand: () => number = Math.random): number {
  const base = randomGapMs(line, rand);
  let openMinutes = line.sendEndMinute - line.sendStartMinute;
  if (
    line.breakStartMinute != null &&
    line.breakEndMinute != null &&
    line.breakEndMinute > line.breakStartMinute &&
    line.breakStartMinute >= line.sendStartMinute &&
    line.breakEndMinute <= line.sendEndMinute
  ) {
    openMinutes -= line.breakEndMinute - line.breakStartMinute;
  }
  openMinutes = Math.max(60, openMinutes);
  const cap = effectiveCap(line, now);
  if (cap <= 0) return base;
  const spreadMs = (openMinutes * 60_000) / cap;
  const r = Math.min(Math.max(rand(), 0), 0.999_999);
  const spreadGap = spreadMs * (0.5 + 0.6 * r);
  return Math.round(Math.max(base, spreadGap));
}

/**
 * Deterministic first-send jitter (0–44 minutes) for a line on a local day, so
 * the day's first cold text isn't always at the exact window start.
 */
export function firstSendOffsetMinutes(lineKey: string, dateKey: string): number {
  const input = `${lineKey}|${dateKey}`;
  let hash = 0x811c9dc5;
  for (let i = 0; i < input.length; i++) {
    hash ^= input.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193);
  }
  return (hash >>> 0) % 45;
}

export type ColdDueReason = "off" | "paused" | "outside_window" | "cap_reached" | "waiting_gap" | "due";

export interface ColdDue {
  due: boolean;
  reason: ColdDueReason;
  /** When the next cold text may go out, or null when nothing is going to change on its own (off/paused/due). */
  nextAt: Date | null;
}

/**
 * The whole "may I send a cold text right now?" rule, in one place, with the
 * reason so the UI can say why not. `sentToday` is the line's auto_cold sends
 * with status "sent" since local midnight.
 */
export function coldSendDue(
  line: PacingLine,
  sentToday: number,
  now: Date,
  lineKey?: string
): ColdDue {
  if (!line.autoSend) return { due: false, reason: "off", nextAt: null };
  if (line.pausedReason) return { due: false, reason: "paused", nextAt: null };
  if (line.heldUntil && line.heldUntil.getTime() > now.getTime()) {
    // Early stop for the day. Reported as cap_reached (iOS decodes a fixed set
    // of reasons) with the resume time in nextAt.
    return { due: false, reason: "cap_reached", nextAt: line.heldUntil };
  }
  if (!isInWindow(line, now)) {
    return { due: false, reason: "outside_window", nextAt: nextWindowStart(line, now) };
  }
  if (sentToday >= effectiveCap(line, now)) {
    // The cap resets at local midnight, and the next window opens afterwards.
    return { due: false, reason: "cap_reached", nextAt: nextDayWindowStart(line, now) };
  }
  if (isInBreak(line, now)) {
    // Reported as outside_window: the apps (iOS decodes a fixed set) already
    // show "Sending today at …" from nextAt.
    return { due: false, reason: "outside_window", nextAt: breakEnd(line, now) };
  }
  if (lineKey && sentToday === 0) {
    const local = localParts(now, line.timeZone);
    const offset = firstSendOffsetMinutes(lineKey, local.dateKey);
    const earliestMinute = line.sendStartMinute + offset;
    if (local.minuteOfDay < earliestMinute) {
      const w = wallClock(now, line.timeZone);
      return {
        due: false,
        reason: "waiting_gap",
        nextAt: wallTimeToDate(
          w.year,
          w.month,
          w.day,
          Math.floor(earliestMinute / 60),
          earliestMinute % 60,
          line.timeZone
        ),
      };
    }
  }
  if (line.nextSendAt && line.nextSendAt.getTime() > now.getTime()) {
    return { due: false, reason: "waiting_gap", nextAt: line.nextSendAt };
  }
  return { due: true, reason: "due", nextAt: null };
}
