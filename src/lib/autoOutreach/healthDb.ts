/**
 * DB side of the early-stop health check (lib/autoOutreach/health.ts holds the
 * pure rules). Reads sends/replies, computes the market baseline, and records
 * a hold on the line with one push notification.
 */

import { eq, sql } from "drizzle-orm";
import { db } from "@/db";
import { imessageLines, type ImessageLine } from "@/db/schema";
import { getMarkets } from "@/lib/marketsData";
import { loadColdSmsSends, type MarketSend } from "@/lib/marketPerformance";
import { notifyOutreachHeld } from "@/lib/push";
import { evaluateHealth, isBadDay, type DaySend, type HealthResult } from "./health";
import {
  addLocalDays,
  localParts,
  nextDayWindowStart,
  startOfLocalDay,
  type PacingLine,
} from "./pacing";

const HOUR_MS = 60 * 60 * 1000;
const DAY_MS = 24 * HOUR_MS;

/** Market baseline window and guardrails. */
export const BASELINE_DAYS = 60;
export const BASELINE_SETTLE_HOURS = 12;
export const BASELINE_MIN_TEXTS = 60;
export const BASELINE_DEFAULT_RATE = 0.15;
export const BASELINE_MIN_RATE = 0.08;
export const BASELINE_MAX_RATE = 0.35;
// Six hours: a 60-day rate barely moves within a day, and each load reads
// ~2k send rows (Neon's transfer quota took prod down once, 2026-12-07).
export const BASELINE_CACHE_MS = 6 * 60 * 60 * 1000;

const PROBE_LOOKBACK_DAYS = 7;

const baselineCache = new Map<string, { rate: number; computedAt: number; expiresAt: number }>();

/**
 * Reply rate of `marketKey`'s settled cold SMS sends: sent in the last 60
 * days, at least 12 h old, and before local today. Fewer than 60 texts → 0.15,
 * clamped to [0.08, 0.35].
 */
export function baselineRateFromSends(
  sends: MarketSend[],
  marketKey: string,
  now: Date,
  timeZone: string = "America/Los_Angeles"
): number {
  const nowMs = now.getTime();
  const sinceMs = nowMs - BASELINE_DAYS * DAY_MS;
  const settledOf = nowMs - BASELINE_SETTLE_HOURS * HOUR_MS;
  const todayStartMs = startOfLocalDay(now, timeZone).getTime();

  let texts = 0;
  let replied = 0;
  for (const send of sends) {
    if (send.market !== marketKey) continue;
    if (send.sentAt < sinceMs) continue;
    if (send.sentAt > settledOf) continue;
    if (send.sentAt >= todayStartMs) continue;
    texts++;
    if (send.respondedAt != null) replied++;
  }

  const rate = texts < BASELINE_MIN_TEXTS ? BASELINE_DEFAULT_RATE : replied / texts;
  return Math.min(BASELINE_MAX_RATE, Math.max(BASELINE_MIN_RATE, rate));
}

/** The cached baseline if this instance has one, else null. Never queries. */
export function peekBaselineRate(marketKey: string, now: Date = new Date()): number | null {
  const cached = baselineCache.get(marketKey);
  return cached && now.getTime() < cached.expiresAt ? cached.rate : null;
}

export async function getBaselineRate(marketKey: string, now: Date): Promise<number> {
  const nowMs = now.getTime();
  const cached = baselineCache.get(marketKey);
  if (cached && nowMs >= cached.computedAt && nowMs < cached.expiresAt) {
    return cached.rate;
  }

  const mk = await getMarkets();
  const timeZone = mk.get(marketKey)?.timeZone ?? "America/Los_Angeles";
  const since = new Date(nowMs - BASELINE_DAYS * DAY_MS);
  const sends = await loadColdSmsSends(since);
  const rate = baselineRateFromSends(sends, marketKey, now, timeZone);

  baselineCache.set(marketKey, {
    rate,
    computedAt: nowMs,
    expiresAt: nowMs + BASELINE_CACHE_MS,
  });
  return rate;
}

/**
 * One line's confirmed automated cold texts in [from, to), joined to their
 * message_sends row for the reply time and decline outcome.
 */
export async function getLineDaySends(
  line: Pick<ImessageLine, "id">,
  from: Date,
  to: Date
): Promise<DaySend[]> {
  const result = await db.execute<{
    sent_at: string | Date;
    responded_at: string | Date | null;
    declined: boolean;
  }>(sql`
    select
      o.sent_at,
      m.responded_at,
      (m.result = 'declined' or (a.relationship_status = 'declined' and m.responded_at is not null)) as declined
    from imessage_outbox o
    left join message_sends m on m.id = o.message_send_id
    left join agents a on a.id = coalesce(m.agent_id, o.agent_id)
    where o.line_id = ${line.id}::uuid
      and o.kind = 'auto_cold'
      and o.status = 'sent'
      and o.sent_at >= ${from.toISOString()}::timestamptz
      and o.sent_at < ${to.toISOString()}::timestamptz
    order by o.sent_at asc
  `);

  return result.rows.map((row) => ({
    sentAt: new Date(row.sent_at),
    respondedAt: row.responded_at ? new Date(row.responded_at) : null,
    declined: Boolean(row.declined),
  }));
}

/**
 * Checks one line right now. Skips when "Keep sending" overrode health for
 * today. A previous sending day in the last 7 days that was bad makes today a
 * probe day (stricter). On hold: records heldUntil (next day's window start)
 * and heldReason, sends one push, and returns the result.
 */
export async function checkLineHealth(
  line: ImessageLine,
  now: Date = new Date()
): Promise<HealthResult | null> {
  if (line.healthOverrideUntil && line.healthOverrideUntil.getTime() > now.getTime()) {
    return null;
  }

  const timeZone = line.timeZone;
  const todayStart = startOfLocalDay(now, timeZone);
  const tomorrowStart = addLocalDays(todayStart, 1, timeZone);
  const marketKey = line.marketKey ?? "unassigned";

  const [today, baselineRate, history] = await Promise.all([
    getLineDaySends(line, todayStart, tomorrowStart),
    getBaselineRate(marketKey, now),
    getLineDaySends(line, addLocalDays(todayStart, -PROBE_LOOKBACK_DAYS, timeZone), todayStart),
  ]);

  let probe = false;
  if (history.length > 0) {
    const byDay = new Map<string, DaySend[]>();
    for (const send of history) {
      const key = localParts(send.sentAt, timeZone).dateKey;
      const list = byDay.get(key) ?? [];
      list.push(send);
      byDay.set(key, list);
    }
    const previousKey = [...byDay.keys()].sort().at(-1);
    if (previousKey) {
      const previousSends = byDay.get(previousKey)!;
      const dayStart = startOfLocalDay(previousSends[0].sentAt, timeZone);
      const dayEnd = addLocalDays(dayStart, 1, timeZone);
      const asOf = new Date(
        Math.min(now.getTime(), dayEnd.getTime() + BASELINE_SETTLE_HOURS * HOUR_MS)
      );
      probe = isBadDay(previousSends, baselineRate, asOf);
    }
  }

  const result = evaluateHealth({ today, baselineRate, probe, now });
  if (!result.hold) return result;

  const heldUntil =
    nextDayWindowStart(line as PacingLine, now) ?? tomorrowStart;
  await db
    .update(imessageLines)
    .set({ heldUntil, heldReason: result.reason })
    .where(eq(imessageLines.id, line.id));

  // Confirm whether the line's texts are actually arriving; if they are, the
  // low replies were just a slow day. Dynamic import keeps the two DB modules
  // from forming an import cycle.
  try {
    const { startDeliverabilityRun } = await import("@/lib/deliverability/check");
    await startDeliverabilityRun("health_hold", { onlyLineIds: [line.id] });
  } catch (err) {
    console.error("deliverability health_hold run failed", line.id, err);
  }

  try {
    const mk = await getMarkets();
    const label = mk.label(line.marketKey) || line.label || line.phone;
    await notifyOutreachHeld(
      `${label} texting stopped for today`,
      `${result.reason ?? "Replies are well below normal today."} Open Leads to keep sending.`,
      line.marketKey ?? ""
    );
  } catch (err) {
    console.error("outreach-held push failed", line.id, err);
  }

  return result;
}

/**
 * "Keep sending": clears the hold and silences the health check for the rest
 * of the line's local day.
 */
export async function resumeHeldLine(lineId: string): Promise<void> {
  const [line] = await db
    .select({ timeZone: imessageLines.timeZone })
    .from(imessageLines)
    .where(eq(imessageLines.id, lineId));
  if (!line) return;

  const now = new Date();
  const nextLocalDay = addLocalDays(startOfLocalDay(now, line.timeZone), 1, line.timeZone);
  await db
    .update(imessageLines)
    .set({ heldUntil: null, heldReason: null, healthOverrideUntil: nextLocalDay })
    .where(eq(imessageLines.id, lineId));
}
