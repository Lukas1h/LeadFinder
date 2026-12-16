import { brokerageForAgent } from "@/lib/agentBrokerage";
import { isBigBrokerage } from "@/lib/bigBrokerages";
import { isWarmAgentStatus } from "@/lib/pipeline";
import type { ColdQueueEntry } from "@/lib/autoOutreach/pick";
import { walk } from "./interpreter";
import { getListingColdOutreachMeta, buildMessageOptionsPrefetch } from "@/app/messageActions";
import {
  getNewAgentColdOutreachMeta,
  NEW_AGENT_SECTION,
  type AgentLeadPrefetch,
} from "@/lib/newAgents";
import {
  resolveTemplateRef,
  type AutomationSource,
  type AutomationSpec,
  type FactDef,
  type Facts,
  type SourceItem,
} from "./spec";

/**
 * Cold auto-send's source and per-lead facts. There is no batch enrollment
 * here: `claimNextCold` already has the queue entry in hand and asks the graph
 * only "which template for this lead, or skip?" — `load` returns nothing.
 *
 * Everything in the facts list is what getMessageOptions / pickRecommendedPreset
 * / getAgentLeadOptions decide on, computed through the same helpers they use
 * (getListingColdOutreachMeta / getNewAgentColdOutreachMeta) so the graph and
 * the legacy picker can never drift on office matching, near-shoot, known
 * agents or section criteria.
 */

const FACTS: FactDef[] = [
  {
    name: "entryKind",
    type: "string",
    description: "The queue entry kind: a listing card or a newly licensed agent card.",
    values: ["listing", "new_agent"],
  },
  {
    name: "badge",
    type: "string",
    description: "The queue badge shown for the lead.",
    values: ["Photo", "Video", "Backup", "Near shoot", "New agent"],
  },
  {
    name: "leadSection",
    type: "string",
    description: "The listing's Leads-page section (new_agent for newly licensed cards).",
    values: ["photo", "video", "backup", "texted", "unlikely", "new_agent"],
  },
  {
    name: "nearShoot",
    type: "boolean",
    description: "The listing is near a home Lukas shot recently (the Near your shoots rule).",
  },
  {
    name: "knownAgent",
    type: "boolean",
    description: "The agent is warm or better (already knows Lukas).",
  },
  {
    name: "officeTemplate",
    type: "string",
    description:
      "Name of the same-office template legacy would pick for this lead's office (listing exact-office match or new-agent brand match), else null.",
  },
  {
    name: "isComingSoon",
    type: "boolean",
    description: "The listing is marked coming soon (false for new-agent cards).",
  },
  {
    name: "sitting",
    type: "boolean",
    description: "The listing is sitting (30+ days on market or a recent price cut; false for new-agent cards).",
  },
  {
    name: "score",
    type: "number",
    description: "The listing's photo score, null when unscored or for a new-agent card.",
  },
  {
    name: "price",
    type: "number",
    description: "The listing's price, null for a new-agent card.",
  },
  {
    name: "ageDays",
    type: "number",
    description: "Days on market for the listing, null for a new-agent card.",
  },
  {
    name: "photoCount",
    type: "number",
    description: "Photo count on the listing, null for a new-agent card.",
  },
  {
    name: "market",
    type: "string",
    description: "The market key the lead and its template variants resolve in.",
  },
  {
    name: "bigBrokerage",
    type: "boolean",
    description: "The agent's brokerage is a big national brand.",
  },
];

export const coldQueueSource: AutomationSource = {
  key: "cold_queue",
  label: "Cold queue",
  description:
    "The cold auto-send queue: each market's Photo/Video/Backup listing cards and newly licensed agent cards, in claimNextCold order. Decides the template (or skip) for one lead; the existing cold auto-send runtime still queues, paces and records sends.",
  facts: FACTS,
  params: [],
  async load(): Promise<SourceItem[]> {
    return [];
  },
};

/** Preloaded read-only data for batch callers (the equivalence script). */
export interface ColdQueueFactsContext {
  /** Result of buildMessageOptionsPrefetch: listings/offers/rotation/near-shoot/offices/agents. */
  messageOptionsPrefetch?: Awaited<ReturnType<typeof buildMessageOptionsPrefetch>>;
  /** Shared new-agent rows/offices/rotation/market (can be built from messageOptionsPrefetch). */
  agentLeadPrefetch?: AgentLeadPrefetch;
  /** brokerageByAgent() result, to avoid one query per lead in batch checks. */
  brokerages?: Map<string, string>;
}

/**
 * The graph facts for one cold queue entry, computed read-only from the same
 * inputs getMessageOptions / getAgentLeadOptions and pick.ts use.
 */
export async function coldQueueFacts(
  entry: ColdQueueEntry,
  context?: ColdQueueFactsContext
): Promise<Facts> {
  if (entry.kind === "listing" && entry.listingId) {
    const meta = await getListingColdOutreachMeta(
      entry.listingId,
      "initial_outreach",
      context?.messageOptionsPrefetch
    );
    if (!meta) throw new Error(`cold queue: listing ${entry.listingId} not found`);
    const brokerage = context?.brokerages?.get(entry.agentId) ?? (await brokerageForAgent(entry.agentId));
    return {
      entryKind: entry.kind,
      badge: entry.badge,
      leadSection: meta.facts.leadSection,
      nearShoot: meta.nearShoot,
      knownAgent: meta.knownAgent,
      officeTemplate: meta.officeTemplate,
      isComingSoon: meta.facts.isComingSoon,
      sitting: meta.facts.sitting,
      score: meta.facts.score,
      price: meta.facts.price,
      ageDays: meta.facts.ageDays,
      photoCount: meta.facts.photoCount,
      market: meta.listingMarket,
      bigBrokerage: isBigBrokerage(brokerage),
    };
  }

  const meta = await getNewAgentColdOutreachMeta(entry.agentId, context?.agentLeadPrefetch);
  if (!meta) throw new Error(`cold queue: agent ${entry.agentId} not found`);
  const brokerage =
    context?.brokerages?.get(entry.agentId) ??
    (await brokerageForAgent(entry.agentId, meta.agent.brokerage));
  return {
    entryKind: entry.kind,
    badge: entry.badge,
    leadSection: NEW_AGENT_SECTION,
    nearShoot: false,
    knownAgent: isWarmAgentStatus(meta.agent.relationshipStatus),
    officeTemplate: meta.officeTemplate,
    isComingSoon: false,
    sitting: false,
    score: null,
    price: null,
    ageDays: null,
    photoCount: null,
    market: meta.market,
    bigBrokerage: isBigBrokerage(brokerage),
  };
}

export type ColdTemplateDecision = { template: string } | { skip: string };

/**
 * Walks the cold_outreach graph from `start` and returns the template name the
 * send node names (resolving fromFact) or the node id to skip. A send whose
 * fromFact is missing/empty skips the lead (docs/AUTOMATIONS.md), as does an
 * end node. Any other stop type is an invalid cold_outreach spec and throws.
 */
export function decideColdTemplate(
  spec: AutomationSpec,
  facts: Facts,
  now: Date = new Date()
): ColdTemplateDecision {
  const result = walk(spec, spec.start, facts, now);
  const stop = result.stop;
  if (stop.kind === "end") return { skip: stop.node };
  if (stop.kind !== "send") {
    throw new Error(`cold_outreach graph stopped on ${stop.kind} at "${stop.node}" (only send/end are valid)`);
  }
  const node = spec.nodes[stop.node];
  if (!node || node.type !== "send") {
    throw new Error(`cold_outreach graph: send stop "${stop.node}" is not a send node`);
  }
  if (node.messages.length !== 1) {
    throw new Error(`cold_outreach graph: send "${stop.node}" must name exactly one template`);
  }
  const template = resolveTemplateRef(node.messages[0], facts);
  if (!template) return { skip: stop.node };
  return { template };
}

/**
 * The preset option a send node's resolved template name refers to: match by
 * message_presets.system_key first, else by displayed preset name (the same
 * precedence validate.ts uses for template refs).
 */
export function optionForTemplate<T extends { presetName: string; systemKey?: string | null }>(
  options: readonly T[],
  templateName: string
): T | undefined {
  return (
    options.find((option) => option.systemKey === templateName) ??
    options.find((option) => option.presetName === templateName)
  );
}
