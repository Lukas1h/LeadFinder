import type { AutoReplyMode, ReplyRunStatus } from "@/db/schema";
import { isLowConfidence, isSilentDecline, shouldDoNotContact, type ReplyRead } from "./intents";
import type { PickResult } from "./pick";

/**
 * Mode handling and scheduling for auto replies.
 *
 * - off     → no run (the trigger returns before this).
 * - shadow  → the run is recorded, nothing is sent.
 * - approve → awaiting_approval; Lukas taps Approve.
 * - live    → scheduled 1-4 minutes out, moved into the line's send window.
 *
 * Pure so the test script can pin time, randomness and the time zone.
 */

export interface SendWindow {
  sendDays: number[];
  sendStartMinute: number;
  sendEndMinute: number;
  timeZone: string;
}

export interface RunDecision {
  status: Extract<
    ReplyRunStatus,
    "flagged" | "do_not_contact" | "shadow" | "awaiting_approval" | "scheduled"
  >;
  scheduledFor?: Date;
  flagReason?: string;
}

/** The status a clean, picked response gets in this mode; null = off. */
export function statusForMode(mode: string | null | undefined): "shadow" | "awaiting_approval" | "scheduled" | null {
  switch (mode) {
    case "shadow":
      return "shadow";
    case "approve":
      return "awaiting_approval";
    case "live":
      return "scheduled";
    default:
      return null;
  }
}

export function isAutoReplyMode(value: unknown): value is AutoReplyMode {
  return value === "off" || value === "shadow" || value === "approve" || value === "live";
}

const WEEKDAYS: Record<string, number> = {
  Sun: 0,
  Mon: 1,
  Tue: 2,
  Wed: 3,
  Thu: 4,
  Fri: 5,
  Sat: 6,
};

export interface LocalTime {
  weekday: number;
  /** Minute of day, 0-1439. */
  minute: number;
  year: number;
  month: number;
  day: number;
  hour: number;
}

/** A timestamp's wall-clock parts in a line's time zone. */
export function localTime(date: Date, timeZone: string): LocalTime {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone,
    weekday: "short",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
  }).formatToParts(date);
  const get = (type: string) => parts.find((part) => part.type === type)?.value ?? "";
  const hour = Number(get("hour")) % 24;
  const minute = Number(get("minute"));
  return {
    weekday: WEEKDAYS[get("weekday")] ?? 0,
    minute: hour * 60 + minute,
    year: Number(get("year")),
    month: Number(get("month")),
    day: Number(get("day")),
    hour,
  };
}

/** The UTC instant for a wall-clock time in a time zone (two passes handle DST). */
function zonedDate(year: number, month: number, day: number, minuteOfDay: number, timeZone: string): Date {
  const hour = Math.floor(minuteOfDay / 60);
  const minute = minuteOfDay % 60;
  const wall = Date.UTC(year, month - 1, day, hour, minute);
  let guess = wall;
  for (let i = 0; i < 3; i++) {
    const local = localTime(new Date(guess), timeZone);
    // local.minute is minute-of-day; Date.UTC wants the minute component.
    const localAsUtc = Date.UTC(local.year, local.month - 1, local.day, local.hour, local.minute % 60);
    const offset = localAsUtc - guess;
    const next = wall - offset;
    if (next === guess) break;
    guess = next;
  }
  return new Date(guess);
}

/** True when this instant is inside the line's sending window. */
export function inSendWindow(date: Date, window: SendWindow): boolean {
  const local = localTime(date, window.timeZone);
  return (
    window.sendDays.includes(local.weekday) &&
    local.minute >= window.sendStartMinute &&
    local.minute < window.sendEndMinute
  );
}

/**
 * `date` unchanged when it already falls in the sending window, else the start
 * of the next allowed window (today's if it hasn't opened yet, otherwise the
 * next allowed day).
 */
export function moveIntoWindow(date: Date, window: SendWindow): Date {
  if (window.sendDays.length === 0) return date;
  const start = Math.max(0, Math.min(1439, window.sendStartMinute));
  const end = Math.max(start + 1, Math.min(1440, window.sendEndMinute));
  if (inSendWindow(date, { ...window, sendStartMinute: start, sendEndMinute: end })) return date;

  const local = localTime(date, window.timeZone);
  for (let add = 0; add <= 7; add++) {
    const weekday = new Date(Date.UTC(local.year, local.month - 1, local.day + add)).getUTCDay();
    if (!window.sendDays.includes(weekday)) continue;
    if (add === 0 && local.minute >= end) continue;
    return zonedDate(local.year, local.month, local.day + add, start, window.timeZone);
  }
  return date;
}

/** Live/approve mode: now + 1-4 minutes, then moved into the line's send window. */
export function scheduleLive(now: Date, window: SendWindow, random: () => number = Math.random): Date {
  const minutes = 1 + Math.floor(Math.min(0.999999, Math.max(0, random())) * 4);
  return moveIntoWindow(new Date(now.getTime() + minutes * 60 * 1000), window);
}

/**
 * A wait step: now + its minutes with ±20% jitter (so a flow doesn't look
 * metronomic), then clamped into the line's send window like the initial
 * live delay. Pure so the test script can pin randomness.
 */
export function scheduleWait(
  now: Date,
  minutes: number,
  window: SendWindow,
  random: () => number = Math.random
): Date {
  const jitter = 0.8 + Math.min(0.999999, Math.max(0, random())) * 0.4;
  const delayMs = Math.round(Math.max(0, minutes) * 60_000 * jitter);
  return moveIntoWindow(new Date(now.getTime() + delayMs), window);
}

export interface DecideRunInput {
  mode: string | null | undefined;
  read: ReplyRead | null;
  candidateCount: number;
  handoff: boolean;
  pick: PickResult | null;
  now: Date;
  window: SendWindow;
  random?: () => number;
}

/**
 * The one decision point: read confidence, stop/hostile, rule handoff, no
 * candidates, Gemini's pick, then the mode. The AI never supplies text; the
 * only thing this can select is an index into already-rendered candidates.
 */
export function decideRun(input: DecideRunInput): RunDecision {
  if (!input.read) {
    return { status: "flagged", flagReason: "Gemini couldn't read the reply." };
  }
  // A stop or hostile message is never answered, even when the read is unsure.
  if (shouldDoNotContact(input.read)) {
    return { status: "do_not_contact" };
  }
  if (isLowConfidence(input.read)) {
    return {
      status: "flagged",
      flagReason: `Gemini read the reply as "${input.read.intent}" with only ${Math.round(
        input.read.confidence * 100
      )}% confidence.`,
    };
  }
  // A confident plain no is declined silently, before any rule can answer it.
  if (isSilentDecline(input.read)) {
    return { status: "do_not_contact" };
  }
  if (input.handoff) {
    return { status: "flagged", flagReason: "A reply rule hands this one to Lukas." };
  }
  if (input.candidateCount === 0) {
    return { status: "flagged", flagReason: "No reply rule matched this reply." };
  }
  if (!input.pick) {
    return { status: "flagged", flagReason: "Gemini couldn't pick a candidate." };
  }
  if (
    input.pick.choice == null ||
    input.pick.choice < 0 ||
    input.pick.choice >= input.candidateCount ||
    !input.pick.natural
  ) {
    return {
      status: "flagged",
      flagReason: input.pick.reason || "Gemini found no candidate that reads like a natural reply.",
    };
  }

  const status = statusForMode(input.mode);
  if (!status) return { status: "flagged", flagReason: "Auto replies are off for this market." };
  if (status === "scheduled") {
    return { status, scheduledFor: scheduleLive(input.now, input.window, input.random) };
  }
  return { status };
}
