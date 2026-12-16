import type { ReplyRead } from "@/lib/autoReply/intents";
import { REPLY_INTENTS } from "@/lib/autoReply/intents";
import type { GatheredCandidates } from "@/lib/autoReply/rules";
import type { MatchedCandidate, ReplyFacts } from "@/lib/autoReply/types";
import type {
  MessageChannel,
  ReplyCandidate,
  ReplyRuleConditions,
  ReplyStep,
} from "@/db/schema";
import type {
  AutomationNode,
  AutomationSpec,
  AutomationSpecInput,
  AutomationSource,
  Condition,
  FactDef,
  FactTest,
  Facts,
} from "./spec";
import { candidateChain, resolveTemplateRef, waitMs } from "./spec";
import { walk } from "./interpreter";

/**
 * First-reply routing as a first_reply automation graph.
 *
 * The graph replaces reply_rules' `gatherCandidates` only — the rest of the
 * auto-reply pipeline (eligibility, Gemini read, stop/hostile/silent-decline,
 * rendering, picking, deciding, dispatch) stays in lib/autoReply. The source's
 * `load` intentionally returns []: replies are inbound events, not enrolled
 * agents; the runtime in trigger.ts feeds the live ReplyFacts into the graph.
 */

const FACTS: FactDef[] = [
  {
    name: "intent",
    type: "string",
    description: "What the agent's reply means (Gemini's fixed intent list).",
    values: [...REPLY_INTENTS],
  },
  {
    name: "market",
    type: "string",
    description: "The line's market key (null for an unattached line).",
  },
  {
    name: "lineId",
    type: "string",
    description: "The automated line the reply came in on.",
  },
  {
    name: "coldPresetId",
    type: "string",
    description: "The template of the cold text being answered (null if unknown).",
  },
  {
    name: "coldVariantId",
    type: "string",
    description: "The variant of the cold text being answered (null if unknown).",
  },
  {
    name: "bigBrokerage",
    type: "boolean",
    description: "Whether the agent works at a big brokerage.",
  },
  {
    name: "hasActiveListing",
    type: "boolean",
    description: "Whether the agent has a listing still in the working pipeline.",
  },
  {
    name: "newAgent",
    type: "boolean",
    description: "Whether the agent is new to the business.",
  },
  {
    name: "hasPortfolioLink",
    type: "boolean",
    description: "Whether the agent already has a portfolio link.",
  },
  {
    name: "hasEmail",
    type: "boolean",
    description: "Whether we have an email address on file for the agent.",
  },
  {
    name: "messageHasEmail",
    type: "boolean",
    description: "Whether the agent gave an email address in their reply.",
  },
  {
    name: "weekday",
    type: "number",
    description: "Day of the week (0–6, Sunday = 0) in the line's time zone.",
  },
  {
    name: "localMinute",
    type: "number",
    description: "Minute of the day (0–1439) in the line's time zone.",
  },
  {
    name: "replyMinutes",
    type: "number",
    description: "How many minutes after the cold text the reply came (null if unknown).",
  },
  {
    name: "confidence",
    type: "number",
    description: "Gemini's confidence in the intent read (0–1); below 0.7 is handled before the graph.",
  },
];

export const firstReplySource: AutomationSource = {
  key: "first_reply",
  label: "First reply",
  description:
    "Routes an agent's first reply to an automated cold text to candidate template chains (or a handoff). Runs inside lib/autoReply/trigger.ts; it never enrolls agents itself.",
  facts: FACTS,
  params: [],
  async load() {
    return [];
  },
};

/**
 * The Facts the graph sees for one reply. `confidence` comes from the Gemini
 * read (0 when there was no usable read); everything else mirrors ReplyFacts
 * exactly so the graph's filter conditions can stand in for ruleMatches.
 */
export function replyFactsToFacts(
  facts: ReplyFacts,
  read: Pick<ReplyRead, "confidence"> | null | undefined
): Facts {
  return {
    intent: facts.intent,
    market: facts.market,
    lineId: facts.lineId,
    coldPresetId: facts.coldPresetId,
    coldVariantId: facts.coldVariantId,
    bigBrokerage: facts.bigBrokerage,
    hasActiveListing: facts.hasActiveListing,
    newAgent: facts.newAgent,
    hasPortfolioLink: facts.hasPortfolioLink,
    hasEmail: facts.hasEmail,
    messageHasEmail: facts.messageHasEmail,
    weekday: facts.weekday,
    localMinute: facts.localMinute,
    replyMinutes: facts.replyMinutes,
    confidence: read && Number.isFinite(read.confidence) ? read.confidence : 0,
  };
}

/** What engineCandidates needs to know about a template name: its preset id and channel. */
export interface FirstReplyPreset {
  id: string;
  channel: MessageChannel;
}

/**
 * Walks the routing part of a first_reply spec (start → filter chain → choose
 * / handoff / end) and turns the resulting choice into the exact shape
 * gatherCandidates returns, so trigger.ts can swap one for the other:
 * every candidate chain becomes a MatchedCandidate with steps resolved from
 * template names (preset id + channel from `presetIdsByName`) and wait nodes
 * converted to minutes via waitMs. `ruleId` is the automation id (a uuid),
 * kept on every candidate and in ruleIds so reply_runs.rule_ids stays uuid[].
 * Throws on a broken graph/template reference; the caller logs and falls back
 * to the legacy reply_rules for that run.
 */
export function engineCandidates(
  spec: AutomationSpec,
  facts: Facts,
  now: Date,
  presetIdsByName: ReadonlyMap<string, FirstReplyPreset>,
  ruleId: string
): GatheredCandidates {
  const { stop } = walk(spec, spec.start, facts, now);

  if (stop.kind === "end") {
    return { ruleIds: [], candidates: [], handoff: false };
  }
  if (stop.kind === "handoff") {
    return { ruleIds: [ruleId], candidates: [], handoff: true };
  }
  if (stop.kind !== "choose") {
    throw new Error(
      `first_reply graph stopped at ${stop.kind} node "${stop.node}"; expected choose, handoff or end`
    );
  }

  const candidates: MatchedCandidate[] = stop.candidates.map((candidate) => {
    const steps: ReplyStep[] = [];
    for (const { id, node } of candidateChain(spec, candidate.next)) {
      switch (node.type) {
        case "send": {
          if (node.messages.length !== 1) {
            throw new Error(
              `first_reply send node "${id}" must name exactly one template (found ${node.messages.length})`
            );
          }
          const template = resolveTemplateRef(node.messages[0], facts);
          if (!template) {
            throw new Error(`first_reply send node "${id}" has an empty template reference`);
          }
          const preset = presetIdsByName.get(template);
          if (!preset) {
            throw new Error(`first_reply send node "${id}": unknown template "${template}"`);
          }
          steps.push({
            type: preset.channel === "email" ? "email" : "text",
            presetId: preset.id,
            variantId: null,
          });
          break;
        }
        case "wait": {
          steps.push({ type: "wait", minutes: waitMs(node) / 60_000 });
          break;
        }
        case "set_status": {
          steps.push({ type: "set_status", relationshipStatus: node.status });
          break;
        }
        default:
          throw new Error(`first_reply candidate chain node "${id}" is a ${node.type}`);
      }
    }
    return { label: candidate.label, steps, ruleId };
  });

  return { ruleIds: [ruleId], candidates, handoff: false };
}

// ── reply_rules → first_reply spec conversion ───────────────────────────────

/** One legacy reply_rules row, as the import script selects it. */
export interface ImportRule {
  id: string;
  name: string;
  position: number;
  enabled: boolean;
  flowStep?: string;
  conditions: ReplyRuleConditions;
  candidates: ReplyCandidate[];
  handoff: boolean;
  stopAfter: boolean;
  createdAt?: string | Date;
}

/** One message_presets row a rule candidate's step points at. */
export interface ImportPreset {
  id: string;
  name: string;
  systemKey?: string | null;
  channel: string;
}

const SET_STATUS_VALUES = ["cold", "warm", "interested", "declined", "ignored"] as const;
type SetStatus = (typeof SET_STATUS_VALUES)[number];

function setArray<T>(values: T[] | null | undefined): values is T[] {
  return Array.isArray(values) && values.length > 0;
}

function slugify(value: string, fallback = "rule"): string {
  const base = value
    .toLowerCase()
    .normalize("NFKD")
    .replace(/[^a-z0-9]+/g, "_")
    .replace(/^_+|_+$/g, "");
  const trimmed = base.slice(0, 64).replace(/_+$/g, "");
  if (!trimmed) return fallback;
  return /^[a-z]/.test(trimmed) ? trimmed : `r_${trimmed}`;
}

class IdAllocator {
  private readonly used = new Set<string>();

  take(preferred: string): string {
    let base = preferred.slice(0, 72).replace(/_+$/g, "");
    if (!base) base = "node";
    if (!/^[a-z]/.test(base)) base = `n_${base}`;
    let id = base;
    let n = 2;
    while (this.used.has(id)) {
      id = `${base}_${n}`;
      n += 1;
    }
    this.used.add(id);
    return id;
  }
}

/** Maps one rule's ReplyRuleConditions to a spec condition (AND of every set field). */
export function ruleConditionsToCondition(c: ReplyRuleConditions): Condition | null {
  const tests: FactTest[] = [];
  if (setArray(c.intents)) tests.push({ fact: "intent", op: "in", value: [...c.intents] });
  if (setArray(c.markets)) tests.push({ fact: "market", op: "in", value: [...c.markets] });
  if (setArray(c.lineIds)) tests.push({ fact: "lineId", op: "in", value: [...c.lineIds] });
  if (setArray(c.coldPresetIds)) tests.push({ fact: "coldPresetId", op: "in", value: [...c.coldPresetIds] });
  if (setArray(c.coldVariantIds)) tests.push({ fact: "coldVariantId", op: "in", value: [...c.coldVariantIds] });
  if (c.bigBrokerage !== undefined) tests.push({ fact: "bigBrokerage", op: "eq", value: c.bigBrokerage });
  if (c.hasActiveListing !== undefined) tests.push({ fact: "hasActiveListing", op: "eq", value: c.hasActiveListing });
  if (c.newAgent !== undefined) tests.push({ fact: "newAgent", op: "eq", value: c.newAgent });
  if (c.hasPortfolioLink !== undefined) tests.push({ fact: "hasPortfolioLink", op: "eq", value: c.hasPortfolioLink });
  if (c.hasEmail !== undefined) tests.push({ fact: "hasEmail", op: "eq", value: c.hasEmail });
  if (c.messageHasEmail !== undefined) tests.push({ fact: "messageHasEmail", op: "eq", value: c.messageHasEmail });
  if (setArray(c.weekdays)) tests.push({ fact: "weekday", op: "in", value: [...c.weekdays] });
  if (c.localMinuteFrom !== undefined) tests.push({ fact: "localMinute", op: "gte", value: c.localMinuteFrom });
  if (c.localMinuteTo !== undefined) tests.push({ fact: "localMinute", op: "lte", value: c.localMinuteTo });
  if (c.maxReplyMinutes !== undefined) tests.push({ fact: "replyMinutes", op: "lte", value: c.maxReplyMinutes });
  if (tests.length === 0) return null;
  return tests.length === 1 ? tests[0] : { all: tests };
}

function waitNodeFor(minutes: number, next: string, where: string): AutomationNode {
  if (!Number.isFinite(minutes) || minutes <= 0) {
    throw new Error(`${where}: wait minutes must be a positive number (got ${minutes})`);
  }
  if (minutes <= 1440) return { type: "wait", minutes, next };
  const days = Math.floor(minutes / 1440);
  const rem = minutes - days * 1440;
  const hours = Math.floor(rem / 60);
  const mins = rem - hours * 60;
  if (days > 90) throw new Error(`${where}: wait ${minutes} minutes exceeds the 90-day wait limit`);
  const node: { type: "wait"; days?: number; hours?: number; minutes?: number; next: string } = {
    type: "wait",
    next,
  };
  if (days > 0) node.days = days;
  if (hours > 0) node.hours = hours;
  if (mins > 0) node.minutes = mins;
  return node;
}

function stepToNode(
  step: ReplyCandidate["steps"][number],
  next: string,
  where: string,
  presetsById: ReadonlyMap<string, ImportPreset>
): AutomationNode {
  switch (step.type) {
    case "text":
    case "email": {
      if (step.variantId != null) {
        throw new Error(
          `${where}: variantId "${step.variantId}" cannot be represented — first_reply send nodes pick a template, not a variant`
        );
      }
      const preset = presetsById.get(step.presetId);
      if (!preset) throw new Error(`${where}: template preset ${step.presetId} not found`);
      const expectedChannel = step.type === "text" ? "sms" : "email";
      if (preset.channel !== expectedChannel) {
        throw new Error(`${where}: ${step.type} step points at ${preset.channel} template "${preset.name}"`);
      }
      return { type: "send", messages: [{ template: preset.name }], next };
    }
    case "wait":
      return waitNodeFor(step.minutes, next, where);
    case "set_status": {
      if (!(SET_STATUS_VALUES as readonly string[]).includes(step.relationshipStatus)) {
        throw new Error(
          `${where}: set_status "${step.relationshipStatus}" is not one of ${SET_STATUS_VALUES.join(", ")}`
        );
      }
      return { type: "set_status", status: step.relationshipStatus as SetStatus, next };
    }
    default: {
      const unknownType = (step as { type?: unknown }).type;
      throw new Error(`${where}: unsupported step type "${String(unknownType)}"`);
    }
  }
}

/**
 * Converts legacy reply_rules (+ the presets their steps reference) into a
 * first_reply automation spec. Pure: no DB, no validation side effects.
 *
 * Rules without stopAfter accumulate candidates: the builder recursively
 * explores (rule index × matched-rule set) and emits one choose node per
 * reachable combination, so the DAG walk matches gatherCandidates exactly.
 */
export function replyRulesToSpec(rules: ImportRule[], presets: ImportPreset[]): AutomationSpecInput {
  const active = rules
    .map((rule, index) => ({ rule, index }))
    .filter(({ rule }) => rule.enabled && (rule.flowStep ?? "first_reply") === "first_reply")
    .sort((a, b) => {
      if (a.rule.position !== b.rule.position) return a.rule.position - b.rule.position;
      const at = a.rule.createdAt ? new Date(a.rule.createdAt).getTime() : 0;
      const bt = b.rule.createdAt ? new Date(b.rule.createdAt).getTime() : 0;
      if (at !== bt) return at - bt;
      return a.index - b.index;
    })
    .map(({ rule }) => rule);

  if (active.length === 0) throw new Error("no enabled first_reply rules to import");

  const presetsById = new Map<string, ImportPreset>();
  for (const preset of presets) presetsById.set(preset.id, preset);

  const ids = new IdAllocator();
  const doneId = ids.take("done");

  // Candidate chains are built once per rule candidate and shared by every
  // choose node (including accumulated combinations) that offers it.
  const chainNodes: { id: string; node: AutomationNode }[] = [];
  const chainStart = new Map<string, string>(); // `${ruleIndex}:${candidateIndex}` → first chain node
  active.forEach((rule, ruleIndex) => {
    const ruleSlug = slugify(rule.name);
    rule.candidates.forEach((candidate, candidateIndex) => {
      const key = `${ruleIndex}:${candidateIndex}`;
      if (candidate.steps.length === 0) {
        chainStart.set(key, doneId);
        return;
      }
      const stepIds = candidate.steps.map((step, stepIndex) =>
        ids.take(`${ruleSlug}_c${candidateIndex + 1}_${step.type}_${stepIndex + 1}`)
      );
      chainStart.set(key, stepIds[0]);
      candidate.steps.forEach((step, stepIndex) => {
        const id = stepIds[stepIndex];
        const next = stepIndex + 1 < stepIds.length ? stepIds[stepIndex + 1] : doneId;
        const where = `rule "${rule.name}" candidate "${candidate.label || `Option ${candidateIndex + 1}`}" step ${stepIndex + 1}`;
        chainNodes.push({ id, node: stepToNode(step, next, where, presetsById) });
      });
    });
  });

  const filterDefs = new Map<string, AutomationNode>();
  const filterOrder: string[] = [];
  const terminalDefs = new Map<string, AutomationNode>();
  const terminalOrder: string[] = [];
  const terminalMemo = new Map<string, string>();
  const stateMemo = new Map<string, string>();

  const terminalFor = (matched: number[]): string => {
    const key = matched.join(",");
    const cached = terminalMemo.get(key);
    if (cached) return cached;
    if (matched.length === 0) {
      terminalMemo.set(key, doneId);
      return doneId;
    }
    const matchedRules = matched.map((index) => active[index]);
    const handoffRules = matchedRules.filter((rule) => rule.handoff);
    const offered: { ruleIndex: number; candidateIndex: number; label: string }[] = [];
    for (const ruleIndex of matched) {
      active[ruleIndex].candidates.forEach((candidate, candidateIndex) => {
        offered.push({
          ruleIndex,
          candidateIndex,
          label: candidate.label || `Option ${candidateIndex + 1}`,
        });
      });
    }

    if (handoffRules.length > 0 && offered.length > 0) {
      throw new Error(
        `cannot express matching rule(s) ${matchedRules.map((r) => `"${r.name}"`).join(" + ")}: ` +
          "a handoff rule and candidate-offering rule(s) match together, but a first_reply graph has either a handoff node or a choose node"
      );
    }

    if (handoffRules.length > 0) {
      const names = handoffRules.map((rule) => rule.name);
      const id = ids.take(`handoff_${handoffRules.map((rule) => slugify(rule.name)).join("_and_")}`);
      terminalDefs.set(id, {
        type: "handoff",
        label: names.join(" + "),
        reason: names.join(" + "),
      });
      terminalOrder.push(id);
      terminalMemo.set(key, id);
      return id;
    }

    if (offered.length > 0) {
      if (offered.length > 5) {
        throw new Error(
          `matching rule(s) ${matchedRules.map((r) => `"${r.name}"`).join(" + ")} offer ` +
            `${offered.length} candidates together, but a choose node allows at most 5`
        );
      }
      const names = matchedRules.map((rule) => rule.name);
      const id = ids.take(`choose_${matchedRules.map((rule) => slugify(rule.name)).join("_and_")}`);
      const candidates = offered.map((entry) => {
        const next = chainStart.get(`${entry.ruleIndex}:${entry.candidateIndex}`);
        if (!next) throw new Error("internal error: missing candidate chain start");
        return { label: entry.label, next };
      });
      terminalDefs.set(id, {
        type: "choose",
        label: names.join(" + "),
        candidates,
      });
      terminalOrder.push(id);
      terminalMemo.set(key, id);
      return id;
    }

    terminalMemo.set(key, doneId);
    return doneId;
  };

  const stateFor = (ruleIndex: number, matched: number[]): string => {
    const key = `${ruleIndex}|${matched.join(",")}`;
    const cached = stateMemo.get(key);
    if (cached) return cached;
    if (ruleIndex >= active.length) {
      const target = terminalFor(matched);
      stateMemo.set(key, target);
      return target;
    }

    const rule = active[ruleIndex];
    const ruleSlug = slugify(rule.name);
    const matchedNames = matched.map((index) => active[index].name);
    const id = ids.take(
      matched.length > 0
        ? `rule_${ruleSlug}_after_${matched.map((index) => slugify(active[index].name)).join("_and_")}`
        : `rule_${ruleSlug}`
    );
    filterOrder.push(id);

    const condition = ruleConditionsToCondition(rule.conditions);
    const when: Condition = condition ?? { fact: "intent", op: "exists" };
    const label = matchedNames.length > 0 ? `${rule.name} (after ${matchedNames.join(" + ")})` : rule.name;
    const withRule = [...matched, ruleIndex];
    const yes = rule.stopAfter ? terminalFor(withRule) : stateFor(ruleIndex + 1, withRule);
    const no = stateFor(ruleIndex + 1, matched);
    const node: AutomationNode = {
      type: "filter",
      label,
      ...(condition ? {} : { note: "unconditional rule — always matches" }),
      when,
      yes,
      no,
    };
    filterDefs.set(id, node);
    stateMemo.set(key, id);
    return id;
  };

  const start = stateFor(0, []);

  const nodes: Record<string, AutomationNode> = {};
  for (const id of filterOrder) {
    const node = filterDefs.get(id);
    if (node) nodes[id] = node;
  }
  for (const id of terminalOrder) {
    const node = terminalDefs.get(id);
    if (node) nodes[id] = node;
  }
  for (const entry of chainNodes) nodes[entry.id] = entry.node;
  nodes[doneId] = { type: "end" };

  return {
    trigger: { source: "first_reply", everyMinutes: 60 },
    limits: { maxEnrollPerDay: 10, quietDays: 7, once: "item", markets: [] },
    start,
    nodes,
  };
}
