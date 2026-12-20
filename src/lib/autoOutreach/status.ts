/**
 * The Leads tab's automated-outreach panel: the market's line, how many cold
 * texts it has sent today, why it isn't sending right now, and the queue that
 * would go out next. Also the two switches Lukas uses (auto send, clear pause).
 */

import { and, asc, count, eq, gte } from "drizzle-orm";
import { db } from "@/db";
import { imessageLines, imessageOutbox, type ImessageLine } from "@/db/schema";
import {
  addLocalDays,
  coldSendDue,
  effectiveCap,
  nextWindowStart,
  startOfLocalDay,
  type ColdDueReason,
} from "./pacing";
import { getColdQueue, type ColdQueueEntry } from "./pick";
import { evaluateHealth } from "./health";
import { getLineDaySends, peekBaselineRate } from "./healthDb";

/** A bridge that checked in within this long is shown as online. */
export const ONLINE_WINDOW_MS = 3 * 60 * 1000;

export interface AutoOutreachLineStatus {
  id: string;
  phone: string;
  label: string | null;
  autoSend: boolean;
  pausedReason: string | null;
  online: boolean;
  lastSeenAt: Date | null;
}

export interface AutoOutreachStatus {
  line: AutoOutreachLineStatus | null;
  /** auto_cold rows with status "sent" since local midnight — what the cap counts. */
  sentToday: number;
  /** Today's allowance under the ramp, or null when the market has no line. */
  cap: number | null;
  /** When the next gap opens, shown only while waiting on it. */
  nextSendAt: Date | null;
  /** Why a cold text isn't going out right now ("due" = it is). */
  state: ColdDueReason;
  /** Next time a send window opens (for "Sending tomorrow at 9:00"). */
  nextWindowStart: Date | null;
  /** Set while the early-stop health check has stopped cold texts for today. */
  held: { reason: string; until: Date } | null;
  /** Today's replies vs expected, for display (null when the market has no line). */
  health: { observed: number; expected: number } | null;
  queue: ColdQueueEntry[];
}

/**
 * Today's cold-text count for the cap. Failed sends don't count: the limit is
 * about volume delivered, and a failure already triggers its own backoff.
 */
export async function countColdSentToday(
  line: Pick<ImessageLine, "id" | "timeZone">,
  now: Date = new Date()
): Promise<number> {
  const [row] = await db
    .select({ n: count() })
    .from(imessageOutbox)
    .where(
      and(
        eq(imessageOutbox.lineId, line.id),
        eq(imessageOutbox.kind, "auto_cold"),
        eq(imessageOutbox.status, "sent"),
        gte(imessageOutbox.sentAt, startOfLocalDay(now, line.timeZone))
      )
    );
  return row?.n ?? 0;
}

export async function getAutoOutreachStatus(marketKey: string): Promise<AutoOutreachStatus> {
  const now = new Date();
  const [line] = await db
    .select()
    .from(imessageLines)
    .where(eq(imessageLines.marketKey, marketKey))
    .orderBy(asc(imessageLines.createdAt))
    .limit(1);

  if (!line) {
    return {
      line: null,
      sentToday: 0,
      cap: null,
      nextSendAt: null,
      state: "off",
      nextWindowStart: null,
      held: null,
      health: null,
      queue: [],
    };
  }

  const todayStart = startOfLocalDay(now, line.timeZone);
  const tomorrowStart = addLocalDays(todayStart, 1, line.timeZone);
  // The panel refreshes every 30 s: it only uses a baseline the send path
  // already cached (healthDb.ts), never loads one, so it can't add Neon reads.
  const baselineRate = peekBaselineRate(line.marketKey ?? "unassigned", now);
  const [queue, sentToday, todaySends] = await Promise.all([
    getColdQueue(line, { now }),
    countColdSentToday(line, now),
    baselineRate == null ? Promise.resolve([]) : getLineDaySends(line, todayStart, tomorrowStart),
  ]);
  const due = coldSendDue(line, sentToday, now, line.id);
  const evaluation =
    baselineRate == null ? null : evaluateHealth({ today: todaySends, baselineRate, probe: false, now });

  return {
    line: {
      id: line.id,
      phone: line.phone,
      label: line.label,
      autoSend: line.autoSend,
      pausedReason: line.pausedReason,
      online: line.lastSeenAt != null && now.getTime() - line.lastSeenAt.getTime() <= ONLINE_WINDOW_MS,
      lastSeenAt: line.lastSeenAt,
    },
    sentToday,
    cap: effectiveCap(line, now),
    nextSendAt: due.reason === "waiting_gap" ? due.nextAt : null,
    state: due.reason,
    // Paused on cap or the mid-day break, coldSendDue knows the real resume time.
    nextWindowStart:
      due.reason === "outside_window" || due.reason === "cap_reached" ? due.nextAt : nextWindowStart(line, now),
    held:
      line.heldUntil && line.heldUntil.getTime() > now.getTime()
        ? { reason: line.heldReason ?? "", until: line.heldUntil }
        : null,
    health: evaluation ? { observed: evaluation.observed, expected: evaluation.expected } : null,
    queue: queue.slice(0, 80),
  };
}

/**
 * The per-market switch. It no longer starts a cap ramp (set
 * `ramp_started_at` by hand for one). Turning it off never clears a pause —
 * `clearPause` is the deliberate second step.
 */
export async function setAutoSend(lineId: string, on: boolean): Promise<void> {
  await db.update(imessageLines).set({ autoSend: on }).where(eq(imessageLines.id, lineId));
}

/** Lukas's "I've seen it, try again" button. */
export async function clearPause(lineId: string): Promise<void> {
  await db.update(imessageLines).set({ pausedReason: null }).where(eq(imessageLines.id, lineId));
}
