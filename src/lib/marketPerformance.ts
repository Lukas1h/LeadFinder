import { sql } from "drizzle-orm";
import { db } from "@/db";
import { imessageLines } from "@/db/schema";
import { agentMarkets } from "@/lib/agentMarket";
import { getMarkets } from "@/lib/marketsData";
import { isLive, type Market } from "@/lib/markets";
import { getAutoOutreachStatus, type AutoOutreachStatus } from "@/lib/autoOutreach/status";

/**
 * The iPhone Home dashboard's first card (2026-12-08): per market, how cold
 * texting is going.
 *
 * - **Texts sent**: every cold outreach text (an initial_outreach SMS send) in
 *   the market, ever.
 * - **Reply rate**: the share of the market's last REPLY_SAMPLE such texts that
 *   were answered (message_sends.responded_at). Texts younger than
 *   REPLY_SETTLE_HOURS are left out: 95% of replies land within 12 hours, so a
 *   text sent this morning hasn't had its chance yet and would drag the rate
 *   down on a busy sending day.
 * - **A week ago**: the same rate as it stood 7 days ago (the same rule applied
 *   then, counting only replies that had arrived by then), for the "up 3%" /
 *   "down 5%" note.
 * - **auto**: the automated line's status (today's count, cap, next send) for
 *   markets with an iMessage line; null otherwise.
 *
 * A text is placed in a market the way the Home funnel does it
 * (lib/funnelSplit.ts): by the listing it was about, else the agent's market.
 * Markets show when they're live or automated and have texted anyone.
 */

export const REPLY_SAMPLE = 100;
export const REPLY_SETTLE_HOURS = 12;
const WEEK_MS = 7 * 24 * 60 * 60 * 1000;

export interface ReplyRate {
  /** Texts in the sample (≤ REPLY_SAMPLE). */
  texts: number;
  replied: number;
  /** replied / texts, 0...1; null with no texts. */
  rate: number | null;
}

export interface MarketPerformance {
  key: Market;
  label: string;
  textsSent: number;
  replyRate: ReplyRate;
  replyRateWeekAgo: ReplyRate;
  /** The automated line's status (queue cut to at most one entry); null when the market has no line. */
  auto: AutoOutreachStatus | null;
}

export interface ColdSmsSendRow {
  agent_id: string | null;
  sent_at: string | Date;
  responded_at: string | Date | null;
  listing_id: string | null;
  city: string | null;
  state: string | null;
  lat: number | null;
  lng: number | null;
  geocode_source: string | null;
}

/** One cold initial_outreach SMS send placed in its market. */
export interface MarketSend {
  market: Market;
  sentAt: number;
  respondedAt: number | null;
}

/**
 * Place cold SMS rows in markets the way the Home funnel does: by the listing
 * they were about, else the agent's market (agentMarkets). Shared by the
 * market performance card and the early-stop baseline (lib/autoOutreach/healthDb.ts).
 */
export async function placeColdSmsSends(rows: ColdSmsSendRow[]): Promise<MarketSend[]> {
  const mk = await getMarkets();
  const fallback = await agentMarkets([
    ...new Set(rows.filter((r) => r.listing_id == null && r.agent_id).map((r) => r.agent_id as string)),
  ]);
  return rows.map((row) => ({
    market:
      row.listing_id == null
        ? (row.agent_id ? fallback.get(row.agent_id) : null) ?? "regional"
        : mk.marketFor({
            city: row.city,
            state: row.state,
            lat: row.lat,
            lng: row.lng,
            geocodeSource: row.geocode_source,
          }),
    sentAt: new Date(row.sent_at).getTime(),
    respondedAt: row.responded_at ? new Date(row.responded_at).getTime() : null,
  }));
}

/**
 * Every cold initial_outreach SMS send (newest first), optionally only those
 * sent at or after `since`, placed in its market.
 */
export async function loadColdSmsSends(since?: Date): Promise<MarketSend[]> {
  const sinceFilter = since ? sql`and s.sent_at >= ${since.toISOString()}::timestamptz` : sql``;
  const sendResult = await db.execute(sql`
    select
      s.agent_id,
      s.sent_at,
      s.responded_at,
      s.listing_id,
      l.city,
      l.state,
      l.lat,
      l.lng,
      l.geocode_source
    from message_sends s
    join message_presets p on p.id = s.preset_id
    left join listings l on l.id = s.listing_id
    where s.channel = 'sms' and p.type = 'initial_outreach'
    ${sinceFilter}
    order by s.sent_at desc
  `);
  return placeColdSmsSends(sendResult.rows as unknown as ColdSmsSendRow[]);
}

/** The last REPLY_SAMPLE texts (newest first) as they stood at `asOf`: a reply only counts once it had arrived. */
function rateOf(rows: { sentAt: number; respondedAt: number | null }[], asOf: number): ReplyRate {
  const settled = asOf - REPLY_SETTLE_HOURS * 60 * 60 * 1000;
  const sample = rows.filter((row) => row.sentAt <= settled).slice(0, REPLY_SAMPLE);
  const replied = sample.filter((row) => row.respondedAt != null && row.respondedAt <= asOf).length;
  return { texts: sample.length, replied, rate: sample.length ? replied / sample.length : null };
}

export async function getMarketPerformance(now: Date = new Date()): Promise<MarketPerformance[]> {
  const [mk, sends, lines] = await Promise.all([
    getMarkets(),
    // ~2k rows of a few short columns: cheap, and the whole history is needed
    // for the all-time count anyway.
    loadColdSmsSends(),
    db.select({ marketKey: imessageLines.marketKey }).from(imessageLines),
  ]);

  const byMarket = new Map<Market, { sentAt: number; respondedAt: number | null }[]>();
  for (const send of sends) {
    const list = byMarket.get(send.market) ?? [];
    list.push({ sentAt: send.sentAt, respondedAt: send.respondedAt });
    byMarket.set(send.market, list);
  }

  const automated = new Set(lines.map((line) => line.marketKey).filter((key): key is string => !!key));
  const weekAgo = now.getTime() - WEEK_MS;

  const markets = mk.all.filter(
    (m) => automated.has(m.key) || (isLive(m) && (byMarket.get(m.key)?.length ?? 0) > 0)
  );

  const result = await Promise.all(
    markets.map(async (m): Promise<MarketPerformance> => {
      // Newest first already (the query's order).
      const sends = byMarket.get(m.key) ?? [];
      let auto: AutoOutreachStatus | null = null;
      if (automated.has(m.key)) {
        const status = await getAutoOutreachStatus(m.key);
        auto = { ...status, queue: status.queue.slice(0, 1) };
      }
      return {
        key: m.key,
        label: m.label,
        textsSent: sends.length,
        replyRate: rateOf(sends, now.getTime()),
        replyRateWeekAgo: rateOf(sends, weekAgo),
        auto,
      };
    })
  );

  // Automated markets first (the ones sending right now), then the usual order.
  return result.sort((a, b) => Number(b.auto != null) - Number(a.auto != null));
}
