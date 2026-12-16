import { inArray } from "drizzle-orm";
import { db } from "@/db";
import { agents, automationRuns, listings } from "@/db/schema";
import { walk } from "./interpreter";
import { loadBaseFacts } from "./baseFacts";
import { renderSend, type RenderAgent, type RenderListing } from "./render";
import { getSource } from "./sources";
import { automatedThreadsFor } from "./threads";
import { agentsInActiveAutomation } from "./active";
import { dedupeKeyFor, effectiveQuietDays } from "./guards";
import type {
  AutomationSpec,
  Facts,
  RunContext,
  SimulateItem,
  SimulateResult,
  SourceItem,
} from "./spec";

/**
 * Dry-runs a spec through the exact enrollment pipeline without any writes,
 * pushes, or AI: source → automated thread → market filter → dedupe → active
 * run → quiet days → base+source facts → walk → render the first send.
 *
 * Every source item examined produces a SimulateItem, including every skipped
 * one with its reason, so the dashboard shows exactly why nobody would get a
 * text. `limit` caps how many source items are examined (default 50); `scanned`
 * is the source's full item count. Read-only: SELECTs only.
 */

const DAY_MS = 24 * 60 * 60 * 1000;

function waitLabel(ms: number): string {
  if (ms >= DAY_MS) {
    const days = ms / DAY_MS;
    return `${Number.isInteger(days) ? days : days.toFixed(1)} day${days === 1 ? "" : "s"}`;
  }
  if (ms >= 3_600_000) {
    const hours = ms / 3_600_000;
    return `${Number.isInteger(hours) ? hours : hours.toFixed(1)} hour${hours === 1 ? "" : "s"}`;
  }
  const minutes = Math.max(1, Math.round(ms / 60_000));
  return `${minutes} minute${minutes === 1 ? "" : "s"}`;
}

export async function simulate(
  spec: AutomationSpec,
  opts: { now?: Date; limit?: number } = {}
): Promise<SimulateResult> {
  const now = opts.now ?? new Date();
  const limit = Math.max(1, Math.min(200, Math.floor(opts.limit ?? 50)));
  const source = getSource(spec.trigger.source);
  if (!source) throw new Error(`Unknown source "${spec.trigger.source}"`);

  const loaded = await source.load(spec.trigger.params ?? {}, now);
  const scanned = loaded.length;
  const sourceItems = loaded.slice(0, limit);
  if (sourceItems.length === 0) return { scanned, items: [] };

  const agentIds = [...new Set(sourceItems.map((item) => item.agentId))];
  const listingIds = [
    ...new Set(
      sourceItems
        .map((item) => item.listingId)
        .filter((id): id is string => typeof id === "string" && id.length > 0)
    )
  ];

  const threads = await automatedThreadsFor(agentIds);
  const quietFloor = effectiveQuietDays(spec.limits.quietDays);
  const dedupeKeys = sourceItems.map((item) => dedupeKeyFor(item, spec.limits.once, "live"));

  const [existingDedupe, activeAgents, factsById, agentRows, listingRows] = await Promise.all([
    dedupeKeys.length
      ? db
          .select({ dedupeKey: automationRuns.dedupeKey })
          .from(automationRuns)
          .where(inArray(automationRuns.dedupeKey, [...new Set(dedupeKeys)]))
      : Promise.resolve([] as { dedupeKey: string }[]),
    agentsInActiveAutomation(),
    loadBaseFacts(agentIds, threads, now),
    db
      .select({
        id: agents.id,
        name: agents.name,
        phone: agents.phone,
        brokerage: agents.brokerage,
        homeCity: agents.homeCity,
        licenseState: agents.licenseState,
      })
      .from(agents)
      .where(inArray(agents.id, agentIds)),
    listingIds.length
      ? db
          .select({
            id: listings.id,
            address: listings.address,
            city: listings.city,
            state: listings.state,
            agentName: listings.agentName,
          })
          .from(listings)
          .where(inArray(listings.id, listingIds))
      : Promise.resolve([] as (RenderListing & { id: string })[]),
  ]);

  const existingKeys = new Set(existingDedupe.map((row) => row.dedupeKey));
  const agentById = new Map<string, RenderAgent & { id: string }>(agentRows.map((row) => [row.id, row]));
  const listingById = new Map<string, RenderListing & { id: string }>(listingRows.map((row) => [row.id, row]));
  const seenKeys = new Set<string>();
  const out: SimulateItem[] = [];

  for (let index = 0; index < sourceItems.length; index++) {
    const item: SourceItem = sourceItems[index];
    const agent = agentById.get(item.agentId);
    const base: Omit<SimulateItem, "outcome" | "reason" | "parts" | "feed"> = {
      agentId: item.agentId,
      agentName: agent?.name ?? item.label ?? "Unknown agent",
      label: item.label,
      path: [],
    };
    const skipped = (reason: string): SimulateItem => ({
      ...base,
      outcome: "skipped",
      reason,
      parts: null,
      feed: null,
    });

    const thread = threads.get(item.agentId);
    if (!thread) {
      out.push(skipped("No automated cold-text thread (this agent was never cold-texted by an automation)."));
      continue;
    }
    if (
      spec.limits.markets.length > 0 &&
      (!thread.marketKey || !spec.limits.markets.includes(thread.marketKey))
    ) {
      out.push(skipped(`Market "${thread.marketKey ?? "none"}" is not in this automation's markets.`));
      continue;
    }
    const dedupeKey = dedupeKeyFor(item, spec.limits.once, "live");
    if (seenKeys.has(dedupeKey)) {
      out.push(skipped("Duplicate source item for this dedupe key."));
      continue;
    }
    seenKeys.add(dedupeKey);
    if (existingKeys.has(dedupeKey)) {
      out.push(skipped("Already has a run with this dedupe key."));
      continue;
    }
    if (activeAgents.has(item.agentId)) {
      out.push(skipped("Already has an active automation run."));
      continue;
    }
    const baseFacts = factsById.get(item.agentId) ?? {};
    const lastOutbound = baseFacts.daysSinceLastOutbound;
    if (typeof lastOutbound === "number" && lastOutbound < quietFloor) {
      out.push(
        skipped(
          `Contacted ${lastOutbound.toFixed(1)} days ago (quiet period is ${quietFloor} days).`
        )
      );
      continue;
    }
    if (!agent) {
      out.push(skipped("The agent row is missing."));
      continue;
    }

    const facts: Facts = { ...baseFacts, ...item.facts };
    const context: RunContext = {
      source: spec.trigger.source,
      label: item.label,
      facts,
      renderExtras: item.renderExtras,
    };
    let walked;
    try {
      walked = walk(spec, spec.start, facts, now);
    } catch (err) {
      out.push({
        ...base,
        outcome: "error",
        reason: err instanceof Error ? err.message : "The graph walk failed.",
        parts: null,
        feed: null,
      });
      continue;
    }
    const path = walked.trace.map((entry) => entry.node);
    const stop = walked.stop;
    const withPath: Omit<SimulateItem, "outcome" | "reason" | "parts" | "feed"> = { ...base, path };

    if (stop.kind === "end") {
      out.push({
        ...withPath,
        outcome: "ends",
        reason: `Ended at "${stop.node}".`,
        parts: null,
        feed: null,
      });
      continue;
    }
    if (stop.kind === "handoff") {
      out.push({
        ...withPath,
        outcome: "would_handoff",
        reason: stop.reason,
        parts: null,
        feed: null,
      });
      continue;
    }
    if (stop.kind === "wait") {
      out.push({
        ...withPath,
        outcome: "would_wait",
        reason: `Pauses ${waitLabel(stop.ms)} at "${stop.node}".`,
        parts: null,
        feed: null,
      });
      continue;
    }
    if (stop.kind === "choose") {
      out.push({
        ...withPath,
        outcome: "error",
        reason: "Choose nodes are only valid in first_reply automations.",
        parts: null,
        feed: null,
      });
      continue;
    }

    const node = spec.nodes[stop.node];
    if (!node || node.type !== "send") {
      out.push({
        ...withPath,
        outcome: "error",
        reason: `Send node "${stop.node}" is missing.`,
        parts: null,
        feed: null,
      });
      continue;
    }
    const listing = item.listingId ? listingById.get(item.listingId) ?? null : null;
    const rendered = await renderSend(node, context, agent, listing, stop.node);
    if ("error" in rendered) {
      out.push({
        ...withPath,
        outcome: "error",
        reason: rendered.error,
        parts: null,
        feed: null,
      });
      continue;
    }
    out.push({
      ...withPath,
      outcome: "would_send",
      reason: null,
      parts: rendered.parts,
      feed: rendered.feed || null,
    });
  }

  return { scanned, items: out };
}
