import { and, eq, gt, inArray } from "drizzle-orm";
import { db } from "@/db";
import { agentInteractions, agents, bookings, listings, messageSends } from "@/db/schema";
import { addressKey } from "@/app/follow-up/data";
import { shotAddresses } from "@/app/follow-up/feeds/shared";
import { agentMarkets } from "@/lib/agentMarket";
import { marketNews, marketNewsLabel, type MarketNews } from "@/lib/marketStatus";
import { naturalStreetName } from "@/lib/sms";
import type { AutomationSource, FactDef, ParamDef, SourceItem } from "../spec";

/**
 * The Follow up board's "news" reason (the Congrats tab): an agent's listing,
 * or a home he shot, went under contract / pending / sold recently and he
 * hasn't been in touch since. This mirrors the news branch of
 * `getFollowUpBoard` (app/follow-up/data.ts), parameterized by which kinds
 * count and how far back to look, and keeping the board's rules: only the
 * board's relationship statuses, one piece of news per agent (a home he shot
 * wins, then the most recent), not snoozed unless the news is newer than the
 * snooze, and nobody he has texted/called since the news happened.
 *
 * The card renders through `suggestFollowUpTexts` with
 * `{ agent, listing, market: agentMarkets().get(agent.id) ?? null, markets,
 * comingSoon, isClient, newsKind, newsShot }`, so `renderExtras` carries those
 * same fields (the runtime supplies agent/listing/markets).
 */
const DAY = 24 * 60 * 60 * 1000;
const NEWS_AGENT_STATUSES = ["regular", "worked_once", "interested", "warm"] as const;
/** Legacy snooze (before snooze lengths were picked): 28 days from dismissal. */
const LEGACY_SNOOZE_DAYS = 28;
const DEFAULT_KINDS: MarketNews[] = ["sold"];
const ALL_KINDS: readonly MarketNews[] = ["under_contract", "pending", "sold"];
const DEFAULT_WITHIN_DAYS = 14;

const FACTS: FactDef[] = [
  {
    name: "newsKind",
    type: "string",
    description: "What happened to the listing: under contract, pending or sold.",
    values: [...ALL_KINDS],
  },
  {
    name: "newsShot",
    type: "boolean",
    description: "He shot the home the news is about.",
  },
  {
    name: "daysSinceNews",
    type: "number",
    description: "Days since the sale status took effect.",
  },
];

const PARAMS: ParamDef[] = [
  {
    name: "kinds",
    type: "string[]",
    description: "Which news kinds count: under_contract, pending, sold.",
    default: [...DEFAULT_KINDS],
  },
  {
    name: "withinDays",
    type: "number",
    description: "How many days back a sale status change still counts.",
    default: DEFAULT_WITHIN_DAYS,
  },
];

function kindsFrom(params: Record<string, unknown>): MarketNews[] {
  const raw = params.kinds;
  if (raw === undefined || raw === null) return [...DEFAULT_KINDS];
  const list = Array.isArray(raw) ? raw : [raw];
  return list.filter((k): k is MarketNews => typeof k === "string" && (ALL_KINDS as readonly string[]).includes(k));
}

function withinDaysFrom(params: Record<string, unknown>): number {
  const raw = params.withinDays;
  const n = typeof raw === "number" ? raw : typeof raw === "string" && raw.trim() ? Number(raw) : NaN;
  return Number.isFinite(n) && n > 0 ? n : DEFAULT_WITHIN_DAYS;
}

interface Sale {
  /** Listing row behind the news, when there is one (a booking can be address-only). */
  listing: { id: string; address: string | null; city: string | null; isComingSoon: boolean } | null;
  /** What dedupeKey uses: the listing id, else the booking id for an address-only job. */
  keyId: string;
  address: string | null;
  city: string | null;
  shot: boolean;
  kind: MarketNews;
  at: Date;
}

export const listingNewsSource: AutomationSource = {
  key: "listing_news",
  label: "Listing news (congrats)",
  description:
    "An agent's listing, or a home he shot, went under contract, pending or sold recently and he hasn't been in touch since.",
  facts: FACTS,
  params: PARAMS,
  async load(params, now): Promise<SourceItem[]> {
    const kinds = kindsFrom(params);
    if (kinds.length === 0) return [];
    const withinDays = withinDaysFrom(params);
    const nowMs = now.getTime();
    const newsSince = new Date(nowMs - withinDays * DAY);

    const candidateAgents = await db
      .select({
        id: agents.id,
        relationshipStatus: agents.relationshipStatus,
        followUpSnoozedUntil: agents.followUpSnoozedUntil,
        followUpDismissedAt: agents.followUpDismissedAt,
        lastContactedAt: agents.lastContactedAt,
      })
      .from(agents)
      .where(inArray(agents.relationshipStatus, [...NEWS_AGENT_STATUSES]));
    if (candidateAgents.length === 0) return [];
    const ids = candidateAgents.map((a) => a.id);

    const [eventful, movedJobs, bookedAddresses, sends, outbound] = await Promise.all([
      db
        .select({
          id: listings.id,
          agentId: listings.agentId,
          address: listings.address,
          city: listings.city,
          isComingSoon: listings.isComingSoon,
          bookingId: listings.bookingId,
          marketStatus: listings.marketStatus,
          marketStatusAt: listings.marketStatusAt,
        })
        .from(listings)
        .where(and(inArray(listings.agentId, ids), gt(listings.marketStatusAt, newsSince))),
      db
        .select({
          id: bookings.id,
          contactAgentId: bookings.contactAgentId,
          listingId: listings.id,
          listingAddress: listings.address,
          listingCity: listings.city,
          listingIsComingSoon: listings.isComingSoon,
          address: bookings.address,
          city: bookings.city,
          marketStatus: bookings.marketStatus,
          marketStatusAt: bookings.marketStatusAt,
        })
        .from(bookings)
        .leftJoin(listings, eq(bookings.listingId, listings.id))
        .where(and(inArray(bookings.contactAgentId, ids), gt(bookings.marketStatusAt, newsSince))),
      shotAddresses(),
      db
        .select({ agentId: messageSends.agentId, at: messageSends.sentAt })
        .from(messageSends)
        .where(inArray(messageSends.agentId, ids)),
      db
        .select({ agentId: agentInteractions.agentId, at: agentInteractions.occurredAt })
        .from(agentInteractions)
        .where(and(inArray(agentInteractions.agentId, ids), eq(agentInteractions.direction, "outbound"))),
    ]);

    const shotByHim = (listing: { address: string | null; bookingId: string | null }): boolean => {
      if (listing.bookingId != null) return true;
      const key = addressKey(listing.address);
      return key != null && bookedAddresses.has(key);
    };

    // One piece of news per agent: a home he shot first, then the most recent,
    // among the kinds this trigger asked for.
    const best = new Map<string, Sale>();
    const offer = (agentId: string | null, sale: Sale) => {
      if (!agentId) return;
      const prev = best.get(agentId);
      if (!prev || (sale.shot && !prev.shot) || (sale.shot === prev.shot && sale.at > prev.at)) best.set(agentId, sale);
    };
    for (const l of eventful) {
      const kind = marketNews(l.marketStatus);
      if (!kind || !kinds.includes(kind) || !l.marketStatusAt) continue;
      offer(l.agentId, {
        listing: { id: l.id, address: l.address, city: l.city, isComingSoon: l.isComingSoon },
        keyId: l.id,
        address: l.address,
        city: l.city,
        shot: shotByHim(l),
        kind,
        at: l.marketStatusAt,
      });
    }
    for (const b of movedJobs) {
      const kind = marketNews(b.marketStatus);
      if (!kind || !kinds.includes(kind) || !b.marketStatusAt) continue;
      offer(b.contactAgentId, {
        listing: b.listingId
          ? {
              id: b.listingId,
              address: b.listingAddress,
              city: b.listingCity,
              isComingSoon: b.listingIsComingSoon ?? false,
            }
          : null,
        keyId: b.listingId ?? b.id,
        address: b.listingAddress ?? b.address,
        city: b.listingCity ?? b.city,
        shot: true,
        kind,
        at: b.marketStatusAt,
      });
    }

    // Last outbound touch (any channel) per agent, the way the board's `open` check counts it.
    const lastOut = new Map<string, number>();
    const bump = (id: string, t: number) => lastOut.set(id, Math.max(lastOut.get(id) ?? 0, t));
    for (const a of candidateAgents) if (a.lastContactedAt) bump(a.id, a.lastContactedAt.getTime());
    for (const s of sends) if (s.agentId) bump(s.agentId, s.at.getTime());
    for (const i of outbound) if (i.agentId) bump(i.agentId, i.at.getTime());

    const due: { agent: (typeof candidateAgents)[number]; sale: Sale }[] = [];
    for (const agent of candidateAgents) {
      const sale = best.get(agent.id);
      if (!sale) continue;
      const at = sale.at.getTime();
      const snoozedAt = agent.followUpDismissedAt?.getTime() ?? 0;
      const snoozedUntil = agent.followUpSnoozedUntil?.getTime() ?? (snoozedAt ? snoozedAt + LEGACY_SNOOZE_DAYS * DAY : 0);
      const snoozed = nowMs < snoozedUntil;
      if (snoozed && !(at > snoozedAt)) continue;
      // He has reached out since it happened, so the moment has passed.
      if ((lastOut.get(agent.id) ?? 0) >= at) continue;
      due.push({ agent, sale });
    }
    if (due.length === 0) return [];

    const markets = await agentMarkets(due.map((d) => d.agent.id));
    return due.map(({ agent, sale }) => {
      const isClient = agent.relationshipStatus === "regular" || agent.relationshipStatus === "worked_once";
      const when = marketNewsLabel(sale.kind, sale.at) + (sale.shot ? " · you shot it" : "");
      const label = [naturalStreetName(sale.address), when].filter(Boolean).join(" · ");
      return {
        agentId: agent.id,
        listingId: sale.listing?.id ?? null,
        dedupeKey: `listing:${sale.keyId}:${sale.kind}`,
        label,
        facts: {
          newsKind: sale.kind,
          newsShot: sale.shot,
          daysSinceNews: Math.max(0, Math.floor((nowMs - sale.at.getTime()) / DAY)),
        },
        renderExtras: {
          market: markets.get(agent.id) ?? null,
          comingSoon: sale.listing?.isComingSoon ?? false,
          isClient,
          newsKind: sale.kind,
          newsShot: sale.shot,
        },
      };
    });
  },
};
