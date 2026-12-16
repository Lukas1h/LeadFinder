import { agentMarkets } from "@/lib/agentMarket";
import { coldFollowUpLabel } from "@/app/follow-up/feeds/coldFollowUps";
import { loadAgentSegments } from "@/lib/coldFollowUp/segment";
import { getColdFollowUpCandidates } from "@/lib/coldFollowUp/triggers";
import type { AutomationSource, FactDef, SourceItem } from "../spec";

/**
 * The Cold Follow up tabs' candidates as an automation source.
 *
 * `getColdFollowUpCandidates` already applies the pool rules (cold, never
 * replied, 21+ days quiet, one cold follow-up ever, passes, strongest trigger
 * first). The runtime layers the automation's own rules on top: automated
 * thread, dedupe, active run, quietDays and market.
 *
 * The card renders both cold texts through `renderColdTexts` with only
 * `{ agent, listing, market: agentMarkets().get(agent.id) ?? null, markets }`,
 * so `renderExtras` carries that same agent market and nothing else.
 */
const FACTS: FactDef[] = [
  {
    name: "trigger",
    type: "string",
    description: "Why the cold follow-up is due: a shoot near their listing, a job in their area, or a listing posted since the first text.",
    values: ["near_shoot", "in_area", "new_listing"],
  },
  {
    name: "showcase",
    type: "boolean",
    description: "The shoot behind the trigger is marked Showcase (false for a new-listing excuse).",
  },
  {
    name: "shootMiles",
    type: "number",
    description: "How far the shoot/job is from their listing in miles (null for a new-listing trigger).",
  },
  {
    name: "hasPhotographer",
    type: "boolean",
    description: "Their listings' recency-weighted photo score says they already have a photographer.",
  },
  {
    name: "highEnd",
    type: "boolean",
    description: "Their median listing price is at or above the high-end line.",
  },
];

export const coldFollowUpSource: AutomationSource = {
  key: "cold_follow_up",
  label: "Cold follow-up",
  description:
    "Cold agents who never replied to their first text and have a fresh excuse: a shoot near their listing, a job in their area, or a listing they put up since.",
  facts: FACTS,
  params: [],
  async load(_params, now): Promise<SourceItem[]> {
    const nowMs = now.getTime();
    const candidates = await getColdFollowUpCandidates(nowMs);
    if (candidates.length === 0) return [];

    const ids = candidates.map((c) => c.agent.id);
    const [segments, markets] = await Promise.all([loadAgentSegments(ids, nowMs), agentMarkets(ids)]);
    return candidates.map((c) => {
      const seg = segments.get(c.agent.id);
      return {
        agentId: c.agent.id,
        listingId: c.listing.id,
        dedupeKey: `agent:${c.agent.id}`,
        label: coldFollowUpLabel(c, seg),
        facts: {
          trigger: c.trigger,
          showcase: c.shoot?.showcase ?? false,
          shootMiles: c.shoot?.miles ?? null,
          hasPhotographer: seg?.segment === "has_photographer",
          highEnd: seg?.highEnd ?? false,
        },
        renderExtras: { market: markets.get(c.agent.id) ?? null },
      };
    });
  },
};
