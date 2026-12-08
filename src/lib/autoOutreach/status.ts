/**
 * The Leads tab's automated-outreach panel: the market's line, how many cold
 * texts it has sent today, why it isn't sending right now, and the queue that
 * would go out next. Also the two switches Lukas uses (auto send, clear pause).
 */

import { and, asc, count, eq, gte, sql } from "drizzle-orm";
import { db } from "@/db";
import { imessageLines, imessageOutbox, type ImessageLine } from "@/db/schema";
import {
  coldSendDue,
  effectiveCap,
  nextWindowStart,
  startOfLocalDay,
  type ColdDueReason,
} from "./pacing";
import { getColdQueue, type ColdQueueEntry } from "./pick";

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
      queue: [],
    };
  }

  const queue = (await getColdQueue(line, { now })).slice(0, 40);

  const sentToday = await countColdSentToday(line, now);
  const due = coldSendDue(line, sentToday, now);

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
    nextWindowStart: nextWindowStart(line, now),
    queue,
  };
}

/**
 * The per-market switch. Turning it on for the first time starts the cap
 * ramp now, so a new line can't open with 40 cold texts on day one. Turning it
 * off never clears a pause — `clearPause` is the deliberate second step.
 */
export async function setAutoSend(lineId: string, on: boolean): Promise<void> {
  await db
    .update(imessageLines)
    .set(
      on
        ? { autoSend: true, rampStartedAt: sql`coalesce(${imessageLines.rampStartedAt}, now())` }
        : { autoSend: false }
    )
    .where(eq(imessageLines.id, lineId));
}

/** Lukas's "I've seen it, try again" button. */
export async function clearPause(lineId: string): Promise<void> {
  await db.update(imessageLines).set({ pausedReason: null }).where(eq(imessageLines.id, lineId));
}
