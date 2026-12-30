// Client-safe countdown math for the agent dashboard's "photos are coming" card.
// Photos are due by 10:00 AM Pacific on the Pacific calendar day after the
// shoot. Everything here uses Intl for timezone conversion so no date library
// (or server-only import) is needed and DST transitions stay correct.

export type DeliveryState = "unscheduled" | "requested" | "upcoming" | "editing" | "late" | "delivered";

export interface DeliveryStatus {
  state: DeliveryState;
  /** The shoot instant, or null. */
  shootAt: Date | null;
  /** 10:00 Pacific the day after the shoot's Pacific date, or null when there is no shoot time. */
  deadline: Date | null;
  /** 0..1: how far from shoot to deadline we are (0 before the shoot, 1 when delivered or past the deadline). */
  progress: number;
  /** Milliseconds until the deadline (editing) or until the shoot (upcoming); never negative; 0 otherwise. */
  msRemaining: number;
}

const TIME_ZONE = "America/Los_Angeles";
const MINUTE_MS = 60_000;
const DAY_MS = 24 * 60 * MINUTE_MS;

/** Pacific calendar date (year/month/day) for an instant. */
function pacificDate(instant: Date): { year: number; month: number; day: number } {
  const parts = Object.fromEntries(
    new Intl.DateTimeFormat("en-CA", {
      timeZone: TIME_ZONE,
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      second: "2-digit",
      hourCycle: "h23",
    })
      .formatToParts(instant)
      .map((p) => [p.type, p.value])
  );
  return { year: Number(parts.year), month: Number(parts.month), day: Number(parts.day) };
}

/** Milliseconds that Pacific local wall-clock time is ahead of UTC at an instant. */
function pacificOffsetMs(instant: Date): number {
  const parts = Object.fromEntries(
    new Intl.DateTimeFormat("en-CA", {
      timeZone: TIME_ZONE,
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      second: "2-digit",
      hourCycle: "h23",
    })
      .formatToParts(instant)
      .map((p) => [p.type, p.value])
  );
  const asUtc = Date.UTC(
    Number(parts.year),
    Number(parts.month) - 1,
    Number(parts.day),
    Number(parts.hour) % 24,
    Number(parts.minute),
    Number(parts.second)
  );
  return asUtc - Math.floor(instant.getTime() / 1000) * 1000;
}

/** Convert a Pacific wall-clock time to the matching UTC instant. */
function pacificWallClockToDate(year: number, month: number, day: number, hour: number, minute: number): Date {
  const wallClockAsUtc = Date.UTC(year, month - 1, day, hour, minute);
  let instant = wallClockAsUtc;
  for (let i = 0; i < 3; i += 1) {
    const next = wallClockAsUtc - pacificOffsetMs(new Date(instant));
    if (next === instant) break;
    instant = next;
  }
  return new Date(instant);
}

/** 10:00 AM Pacific on the Pacific calendar day after the shoot. */
export function photoDeadline(shootAt: Date): Date {
  const shootDate = pacificDate(shootAt);
  const nextDay = new Date(Date.UTC(shootDate.year, shootDate.month - 1, shootDate.day + 1));
  return pacificWallClockToDate(nextDay.getUTCFullYear(), nextDay.getUTCMonth() + 1, nextDay.getUTCDate(), 10, 0);
}

export function deliveryStatus(input: {
  now: Date;
  shootAt: Date | null;
  dateTentative: boolean;
  shot: boolean;
  delivered: boolean;
}): DeliveryStatus {
  const { now, shootAt, dateTentative, shot, delivered } = input;
  const deadline = shootAt ? photoDeadline(shootAt) : null;

  if (delivered) {
    return { state: "delivered", shootAt, deadline, progress: 1, msRemaining: 0 };
  }
  if (!shootAt || !deadline) {
    return { state: "unscheduled", shootAt: null, deadline: null, progress: 0, msRemaining: 0 };
  }

  const nowMs = now.getTime();
  const shootMs = shootAt.getTime();
  const deadlineMs = deadline.getTime();

  if (dateTentative && !shot) {
    return {
      state: "requested",
      shootAt,
      deadline,
      progress: 0,
      msRemaining: Math.max(0, shootMs - nowMs),
    };
  }
  if (nowMs < shootMs && !shot) {
    return {
      state: "upcoming",
      shootAt,
      deadline,
      progress: 0,
      msRemaining: shootMs - nowMs,
    };
  }
  if (nowMs >= deadlineMs) {
    return { state: "late", shootAt, deadline, progress: 1, msRemaining: 0 };
  }

  const elapsed = nowMs - shootMs;
  const span = deadlineMs - shootMs;
  const progress = Math.min(1, Math.max(0, elapsed / span));
  return {
    state: "editing",
    shootAt,
    deadline,
    progress,
    msRemaining: deadlineMs - nowMs,
  };
}

/** "2 h 15 min", "45 min", "less than a minute", "1 day 3 h". */
export function formatRemaining(ms: number): string {
  const totalMinutes = Math.floor(Math.max(0, ms) / MINUTE_MS);
  if (totalMinutes < 1) return "less than a minute";

  const days = Math.floor(totalMinutes / (DAY_MS / MINUTE_MS));
  const hours = Math.floor((totalMinutes % (DAY_MS / MINUTE_MS)) / 60);
  const minutes = totalMinutes % 60;

  if (days > 0) {
    const dayPart = `${days} ${days === 1 ? "day" : "days"}`;
    return hours > 0 ? `${dayPart} ${hours} h` : dayPart;
  }
  if (hours > 0) {
    return minutes > 0 ? `${hours} h ${minutes} min` : `${hours} h`;
  }
  return `${minutes} min`;
}
