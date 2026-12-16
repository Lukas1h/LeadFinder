import { and, eq, inArray, sql } from "drizzle-orm";
import { db } from "@/db";
import {
  agentInteractions,
  agents,
  automationRuns,
  imessageLines,
  imessageMessages,
  listings,
  messageSends,
  type AgentRelationshipStatus,
} from "@/db/schema";
import { brokerageByAgent } from "@/lib/agentBrokerage";
import { isBigBrokerage } from "@/lib/bigBrokerages";
import { localTime } from "@/lib/autoReply/modes";
import type { AutomatedThread, Facts } from "./spec";

/**
 * Loads the engine-wide facts (facts.ts BASE_FACTS) for a batch of agents.
 * Everything is batched: a handful of grouped queries for the whole list, no
 * per-agent round trips and no big columns (no message bodies, no photos).
 *
 * "Last outbound" is any channel on any line — the agent's contact stamp,
 * message sends, logged outbound interactions, and messages the bridge saw go
 * out (so an old manual text still counts even if its interaction is missing).
 * "Last inbound" is the newest inbound interaction, replied send, or inbound
 * iMessage row. `automatedSendsBefore` is the sum of outbox rows queued by
 * previous automation runs for this agent.
 */

const DAY_MS = 24 * 60 * 60 * 1000;
const ACTIVE_LISTING_STATUSES = ["new", "saved", "contacted", "replied", "quoted"] as const;

function asDate(value: Date | string | null | undefined): Date | null {
  if (!value) return null;
  const date = value instanceof Date ? value : new Date(value);
  return Number.isNaN(date.getTime()) ? null : date;
}

function bumpMax(map: Map<string, number>, id: string | null | undefined, at: Date | null): void {
  if (!id || !at) return;
  const ms = at.getTime();
  const current = map.get(id) ?? 0;
  if (ms > current) map.set(id, ms);
}

function daysSince(now: Date, at: number | undefined): number | null {
  if (at == null || at <= 0) return null;
  return Math.max(0, (now.getTime() - at) / DAY_MS);
}

export async function loadBaseFacts(
  agentIds: string[],
  threads: Map<string, AutomatedThread>,
  now: Date = new Date()
): Promise<Map<string, Facts>> {
  const out = new Map<string, Facts>();
  const ids = [...new Set(agentIds)];
  if (ids.length === 0) return out;

  const distinctLineIds = [
    ...new Set(
      ids
        .map((id) => threads.get(id)?.lineId)
        .filter((lineId): lineId is string => typeof lineId === "string" && lineId.length > 0)
    ),
  ];

  const [
    agentRows,
    brokerageMap,
    sendAgg,
    outboundInteractionAgg,
    inboundInteractionAgg,
    messageAgg,
    listingRows,
    automationSendAgg,
    lineRows,
  ] = await Promise.all([
    db
      .select({
        id: agents.id,
        relationshipStatus: agents.relationshipStatus,
        lastContactedAt: agents.lastContactedAt,
        newAgentAddedAt: agents.newAgentAddedAt,
        brokerage: agents.brokerage,
      })
      .from(agents)
      .where(inArray(agents.id, ids)),
    brokerageByAgent(),
    db
      .select({
        agentId: messageSends.agentId,
        lastSentAt: sql<string | null>`max(${messageSends.sentAt})`,
        lastRespondedAt: sql<string | null>`max(${messageSends.respondedAt})`,
      })
      .from(messageSends)
      .where(inArray(messageSends.agentId, ids))
      .groupBy(messageSends.agentId),
    db
      .select({
        agentId: agentInteractions.agentId,
        lastAt: sql<string | null>`max(${agentInteractions.occurredAt})`,
      })
      .from(agentInteractions)
      .where(and(inArray(agentInteractions.agentId, ids), eq(agentInteractions.direction, "outbound")))
      .groupBy(agentInteractions.agentId),
    db
      .select({
        agentId: agentInteractions.agentId,
        lastAt: sql<string | null>`max(${agentInteractions.occurredAt})`,
      })
      .from(agentInteractions)
      .where(and(inArray(agentInteractions.agentId, ids), eq(agentInteractions.direction, "inbound")))
      .groupBy(agentInteractions.agentId),
    db
      .select({
        agentId: imessageMessages.agentId,
        direction: imessageMessages.direction,
        lastAt: sql<string | null>`max(${imessageMessages.sentAt})`,
      })
      .from(imessageMessages)
      .where(inArray(imessageMessages.agentId, ids))
      .groupBy(imessageMessages.agentId, imessageMessages.direction),
    db
      .selectDistinct({ agentId: listings.agentId })
      .from(listings)
      .where(
        and(inArray(listings.agentId, ids), inArray(listings.status, ACTIVE_LISTING_STATUSES))
      ),
    db
      .select({
        agentId: automationRuns.agentId,
        sends: sql<number>`coalesce(sum(cardinality(${automationRuns.outboxIds})), 0)::int`,
      })
      .from(automationRuns)
      .where(inArray(automationRuns.agentId, ids))
      .groupBy(automationRuns.agentId),
    distinctLineIds.length
      ? db
          .select({ id: imessageLines.id, timeZone: imessageLines.timeZone })
          .from(imessageLines)
          .where(inArray(imessageLines.id, distinctLineIds))
      : Promise.resolve([] as { id: string; timeZone: string }[]),
  ]);

  const lastOutbound = new Map<string, number>();
  const lastInbound = new Map<string, number>();
  const activeListing = new Set<string>();

  for (const row of agentRows) {
    if (row.lastContactedAt) bumpMax(lastOutbound, row.id, row.lastContactedAt);
  }
  for (const row of sendAgg) {
    bumpMax(lastOutbound, row.agentId, asDate(row.lastSentAt));
    bumpMax(lastInbound, row.agentId, asDate(row.lastRespondedAt));
  }
  for (const row of outboundInteractionAgg) {
    bumpMax(lastOutbound, row.agentId, asDate(row.lastAt));
  }
  for (const row of inboundInteractionAgg) {
    bumpMax(lastInbound, row.agentId, asDate(row.lastAt));
  }
  for (const row of messageAgg) {
    if (row.direction === "out") bumpMax(lastOutbound, row.agentId, asDate(row.lastAt));
    else bumpMax(lastInbound, row.agentId, asDate(row.lastAt));
  }
  for (const row of listingRows) if (row.agentId) activeListing.add(row.agentId);

  const automatedSends = new Map<string, number>();
  for (const row of automationSendAgg) {
    automatedSends.set(row.agentId, Number(row.sends ?? 0));
  }

  const timeZoneByLine = new Map(lineRows.map((row) => [row.id, row.timeZone]));
  const agentById = new Map(agentRows.map((row) => [row.id, row]));

  for (const id of ids) {
    const agent = agentById.get(id);
    const thread = threads.get(id);
    const timeZone = (thread && timeZoneByLine.get(thread.lineId)) || "America/Los_Angeles";
    const brokerage = brokerageMap.get(id) ?? agent?.brokerage ?? null;
    const outAt = lastOutbound.get(id);
    const inAt = lastInbound.get(id);
    out.set(id, {
      relationshipStatus: (agent?.relationshipStatus ?? "cold") as AgentRelationshipStatus,
      market: thread?.marketKey ?? null,
      daysSinceLastOutbound: daysSince(now, outAt),
      daysSinceLastInbound: daysSince(now, inAt),
      everReplied: inAt != null,
      automatedSendsBefore: automatedSends.get(id) ?? 0,
      hasActiveListing: activeListing.has(id),
      bigBrokerage: isBigBrokerage(brokerage),
      newAgent: agent?.newAgentAddedAt != null,
      weekday: localTime(now, timeZone).weekday,
    });
  }
  return out;
}
