/**
 * A line's daily cold-text plan (since 2026-12-17). Replaces the old queue,
 * which was the Leads board in section order (Photo, Video, Backup) and sent
 * ~90% Backup Option.
 *
 * 1. Pool: every cold candidate in the market (listColdQueue: never Agents you
 *    know / Texted before / Unlikely, one per agent and phone, not yet reached).
 * 2. The cold_outreach graph picks each lead's template (or skips it).
 * 3. Rank: photo data still current first (dataFresh; unscored listings after
 *    scored ones), then the newest pull, then the board's own order (drive,
 *    area code, price / priority).
 * 4. Mix: mix.ts fills the day's remaining quota with capped shares of the
 *    better-performing templates (same office, Bad Photos, Near your shoots,
 *    New agent) and Backup for the rest, interleaved. Bad Photos is currently
 *    off for automated sends (mix.ts BAD_PHOTOS_ENABLED): a Bad Photos pick is
 *    remapped to Backup Option below, so no Bad Photos candidates reach the mix.
 * 5. Preview: each planned lead's texts rendered read-only, simulating the
 *    variant rotation along the plan so the list shows the variant it'll get.
 *
 * Stored as the line's queue_snapshot (planned first, then a reserve), rebuilt
 * hourly by cron/imessage-lines; claimNextCold walks it in order and still
 * re-checks eligibility and the graph at send time.
 */

import { and, eq, gte, inArray, sql } from "drizzle-orm";
import { db } from "@/db";
import { imessageOutbox, messagePresets, type ImessageLine } from "@/db/schema";
import { buildMessageOptionsPrefetch, getMessageOptionsReadOnly } from "@/app/messageActions";
import { brokerageByAgent } from "@/lib/agentBrokerage";
import { coldQueueFacts, decideColdTemplate, optionForTemplate } from "@/lib/automations/coldQueue";
import { getAgentLeadOptionsReadOnly } from "@/lib/newAgents";
import { effectiveCap, localParts, startOfLocalDay } from "./pacing";
import { listColdQueue, loadColdOutreachSpec, renderedFromOption, type ColdQueueEntry } from "./pick";
import { automatedColdTemplate, MIX_ORDER, mixKeyFor, planMix, type MixKey } from "./mix";

/** How many candidates to consider per market. */
const POOL_SIZE = 300;
/** Reserve leads kept after the planned ones. */
const RESERVE_SIZE = 40;

interface Candidate extends ColdQueueEntry {
  mix: MixKey;
  template: string;
  rankFresh: number;
  rankAge: number;
  rankIndex: number;
}

function freshnessNote(dataAgeDays: number | null, pulledAfter: number | null, dataFresh: boolean): string {
  if (dataAgeDays == null) return "";
  const pulled = dataAgeDays === 0 ? "photos pulled today" : dataAgeDays === 1 ? "photos pulled yesterday" : `photos pulled ${dataAgeDays}d ago`;
  if (dataFresh && dataAgeDays > 1 && pulledAfter != null) return `${pulled} (${pulledAfter}d after listing)`;
  return dataFresh ? pulled : `${pulled}, may be outdated`;
}

function reasonFor(mix: MixKey, facts: Record<string, unknown>): string {
  const score = typeof facts.score === "number" ? facts.score : null;
  const fresh = freshnessNote(
    (facts.dataAgeDays as number | null) ?? null,
    (facts.pulledAfterListedDays as number | null) ?? null,
    facts.dataFresh === true
  );
  const parts: string[] = [];
  if (mix === "same_office") parts.push(`Same office as a client (${String(facts.officeTemplate)})`);
  else if (mix === "bad_photos") parts.push(`Photo score ${score}`);
  else if (mix === "near_shoots") parts.push("Near a recent shoot");
  else if (mix === "new_agent") parts.push("Newly licensed");
  else parts.push(score != null ? `Photo score ${score}` : "Unscored");
  if (fresh && mix !== "new_agent") parts.push(fresh);
  return parts.join(" · ");
}

/** Today's auto cold texts per mix bucket (sent or sending). */
async function sentTodayByMix(line: ImessageLine, now: Date): Promise<Partial<Record<MixKey, number>>> {
  const rows = await db
    .select({ name: messagePresets.name, sameOffice: messagePresets.sameOffice, n: sql<number>`count(*)::int` })
    .from(imessageOutbox)
    .leftJoin(messagePresets, eq(messagePresets.id, imessageOutbox.presetId))
    .where(
      and(
        eq(imessageOutbox.lineId, line.id),
        eq(imessageOutbox.kind, "auto_cold"),
        inArray(imessageOutbox.status, ["sent", "sending"]),
        gte(imessageOutbox.createdAt, startOfLocalDay(now, line.timeZone))
      )
    )
    .groupBy(messagePresets.name, messagePresets.sameOffice);
  const out: Partial<Record<MixKey, number>> = {};
  for (const row of rows) {
    const key = row.sameOffice ? "same_office" : mixKeyFor(row.name ?? "", null);
    out[key] = (out[key] ?? 0) + Number(row.n);
  }
  return out;
}

/**
 * Builds the line's plan. Read-only apart from listColdQueue's section refresh
 * (the same writes the Leads page does). Falls back to the plain pool order
 * when the graph is off.
 */
export async function buildColdPlan(line: ImessageLine, now: Date = new Date()): Promise<ColdQueueEntry[]> {
  if (!line.marketKey) return [];
  const pool = await listColdQueue(line.marketKey, POOL_SIZE);
  const spec = await loadColdOutreachSpec();
  if (!spec) return pool.slice(0, 60);

  const listingIds = pool.filter((e) => e.kind === "listing" && e.listingId).map((e) => e.listingId as string);
  const prefetch = await buildMessageOptionsPrefetch("initial_outreach", listingIds);
  const agentLeadPrefetch = { mk: prefetch.mk, offices: prefetch.offices, rotation: prefetch.rotation, rows: prefetch.rows };
  const context = { messageOptionsPrefetch: prefetch, agentLeadPrefetch, brokerages: await brokerageByAgent() };

  const candidates: Candidate[] = [];
  const factsById = new Map<Candidate, Record<string, unknown>>();
  for (const [index, entry] of pool.entries()) {
    try {
      const facts = await coldQueueFacts(entry, context);
      const decision = decideColdTemplate(spec, facts, now);
      if ("skip" in decision) continue;
      // Bad Photos is off for automated sends: those leads get Backup Option.
      const template = automatedColdTemplate(decision.template);
      const mix = mixKeyFor(template, facts.officeTemplate as string | null);
      const dataAge = typeof facts.dataAgeDays === "number" ? facts.dataAgeDays : Number.POSITIVE_INFINITY;
      const candidate: Candidate = {
        ...entry,
        mix,
        template,
        // Current photo data first; an unscored listing (scoring hasn't run
        // yet) waits behind scored ones (its score is shown in the reason).
        rankFresh: facts.dataFresh === true ? (entry.kind === "listing" && facts.score == null ? 1 : 0) : 2,
        rankAge: dataAge,
        rankIndex: index,
      };
      factsById.set(candidate, facts as Record<string, unknown>);
      candidates.push(candidate);
    } catch (err) {
      console.error("cold plan: facts/graph failed", entry.agentId, err);
    }
  }
  candidates.sort((a, b) => a.rankFresh - b.rankFresh || a.rankAge - b.rankAge || a.rankIndex - b.rankIndex);

  // Today's remaining quota, or tomorrow's whole quota once today is done.
  const cap = effectiveCap(line, now);
  const sentByMix = await sentTodayByMix(line, now);
  const sent = MIX_ORDER.reduce((sum, key) => sum + (sentByMix[key] ?? 0), 0);
  const { minuteOfDay } = localParts(now, line.timeZone);
  const dayOver = sent >= cap || minuteOfDay >= line.sendEndMinute;
  const { planned, reserve } = dayOver ? planMix(candidates, cap, {}) : planMix(candidates, cap - sent, sentByMix);

  // Render the planned texts in send order, advancing the variant rotation
  // as if each had been sent, so every row shows the variant it would get.
  const out: ColdQueueEntry[] = [];
  for (const candidate of planned) {
    const facts = factsById.get(candidate) ?? {};
    let preview: string[] | undefined;
    let variantLabel: string | undefined;
    try {
      const options =
        candidate.kind === "listing" && candidate.listingId
          ? (await getMessageOptionsReadOnly(candidate.listingId, "initial_outreach", prefetch)).presets
          : await getAgentLeadOptionsReadOnly(candidate.agentId, agentLeadPrefetch);
      const option = optionForTemplate(options as { presetName: string; systemKey?: string | null }[], candidate.template) as
        | (Parameters<typeof renderedFromOption>[0] & { variantLabel?: string })
        | undefined;
      const rendered = option ? renderedFromOption(option) : null;
      if (option && rendered) {
        preview = rendered.parts;
        variantLabel = option.variantLabel;
        const slot = prefetch.rotation.get(option.variantId);
        if (slot) slot.sent += 1;
      }
    } catch (err) {
      console.error("cold plan: preview failed", candidate.agentId, err);
    }
    out.push(strip(candidate, { planned: true, reason: reasonFor(candidate.mix, facts), preview, variantLabel }));
  }
  for (const candidate of reserve.slice(0, RESERVE_SIZE)) {
    out.push(strip(candidate, { planned: false, reason: reasonFor(candidate.mix, factsById.get(candidate) ?? {}) }));
  }
  return out;
}

function strip(candidate: Candidate, extra: Partial<ColdQueueEntry>): ColdQueueEntry {
  const { rankFresh: _f, rankAge: _a, rankIndex: _i, ...entry } = candidate;
  void _f;
  void _a;
  void _i;
  return { ...entry, ...extra };
}
