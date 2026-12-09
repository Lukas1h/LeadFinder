import type { ReplyCandidate, ReplyRuleConditions } from "@/db/schema";
import type { MatchedCandidate, ReplyFacts } from "./types";

/**
 * First-reply rule matching. Pure: everything a condition can test is in
 * ReplyFacts, so the same code runs against DOM rows and unit-test fixtures.
 *
 * Rules are walked in position order. Every matching rule adds its candidates;
 * a matching `handoff` rule sends the run to Lukas; `stopAfter` ends the walk.
 */

export interface ReplyRuleRow {
  id: string;
  conditions: ReplyRuleConditions;
  candidates: ReplyCandidate[];
  handoff: boolean;
  stopAfter: boolean;
}

function set<T>(values: T[] | null | undefined): values is T[] {
  return Array.isArray(values) && values.length > 0;
}

/** True when every condition the rule actually sets matches; unset/empty = no constraint. */
export function ruleMatches(conditions: ReplyRuleConditions, facts: ReplyFacts): boolean {
  if (set(conditions.intents) && !conditions.intents.includes(facts.intent)) return false;
  if (set(conditions.markets) && (!facts.market || !conditions.markets.includes(facts.market))) return false;
  if (set(conditions.lineIds) && !conditions.lineIds.includes(facts.lineId)) return false;
  if (set(conditions.coldPresetIds) && (!facts.coldPresetId || !conditions.coldPresetIds.includes(facts.coldPresetId))) {
    return false;
  }
  if (set(conditions.coldVariantIds) && (!facts.coldVariantId || !conditions.coldVariantIds.includes(facts.coldVariantId))) {
    return false;
  }
  if (conditions.bigBrokerage !== undefined && conditions.bigBrokerage !== facts.bigBrokerage) return false;
  if (conditions.hasActiveListing !== undefined && conditions.hasActiveListing !== facts.hasActiveListing) return false;
  if (conditions.newAgent !== undefined && conditions.newAgent !== facts.newAgent) return false;
  if (conditions.hasPortfolioLink !== undefined && conditions.hasPortfolioLink !== facts.hasPortfolioLink) return false;
  if (conditions.hasEmail !== undefined && conditions.hasEmail !== facts.hasEmail) return false;
  if (conditions.messageHasEmail !== undefined && conditions.messageHasEmail !== facts.messageHasEmail) return false;
  if (set(conditions.weekdays) && !conditions.weekdays.includes(facts.weekday)) return false;
  if (conditions.localMinuteFrom !== undefined && facts.localMinute < conditions.localMinuteFrom) return false;
  if (conditions.localMinuteTo !== undefined && facts.localMinute > conditions.localMinuteTo) return false;
  if (conditions.maxReplyMinutes !== undefined) {
    if (facts.replyMinutes == null || facts.replyMinutes > conditions.maxReplyMinutes) return false;
  }
  return true;
}

export interface GatheredCandidates {
  /** Every matching rule, in the order walked. */
  ruleIds: string[];
  candidates: MatchedCandidate[];
  /** A matching handoff rule: the run goes to Lukas even if candidates exist. */
  handoff: boolean;
}

/** Walks rules in the order given (callers order by position) and collects candidates. */
export function gatherCandidates(rules: ReplyRuleRow[], facts: ReplyFacts): GatheredCandidates {
  const ruleIds: string[] = [];
  const candidates: MatchedCandidate[] = [];
  let handoff = false;

  for (const rule of rules) {
    if (!ruleMatches(rule.conditions, facts)) continue;
    ruleIds.push(rule.id);
    if (rule.handoff) handoff = true;
    for (const candidate of rule.candidates) {
      candidates.push({ ...candidate, ruleId: rule.id });
    }
    if (rule.stopAfter) break;
  }

  return { ruleIds, candidates, handoff };
}
