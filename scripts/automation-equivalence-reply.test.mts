// Exhaustive equivalence check for moving reply_rules routing onto the
// first_reply graph: legacy gatherCandidates() vs engineCandidates() for every
// intent × market × boolean combination + edge times and cold-text ids.
// Reads a read-only DB snapshot (scripts/fixtures/reply-rules.json); no DB
// writes, no sends, no Gemini calls.
// Run: npx tsx --test scripts/automation-equivalence-reply.test.mts
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { REPLY_INTENTS } from "../src/lib/autoReply/intents";
import { gatherCandidates, type ReplyRuleRow } from "../src/lib/autoReply/rules";
import type { ReplyFacts } from "../src/lib/autoReply/types";
import type { ReplyStep } from "../src/db/schema";
import {
  engineCandidates,
  replyFactsToFacts,
  replyRulesToSpec,
  type FirstReplyPreset,
  type ImportPreset,
  type ImportRule,
} from "../src/lib/automations/firstReply";
import { parseSpec, type AutomationSpec } from "../src/lib/automations/spec";

interface Fixture {
  rules: ImportRule[];
  presets: ImportPreset[];
  markets: string[];
}

const FIXTURE = JSON.parse(
  readFileSync(fileURLToPath(new URL("./fixtures/reply-rules.json", import.meta.url)), "utf8")
) as Fixture;

const AUTOMATION_ID = "11111111-1111-4111-8111-111111111111";
const NOW = new Date("2026-12-16T18:30:00Z");

function activeRules(rules: ImportRule[]): ReplyRuleRow[] {
  return rules
    .filter((rule) => rule.enabled && (rule.flowStep ?? "first_reply") === "first_reply")
    .map((rule, index) => ({ rule, index }))
    .sort((a, b) => {
      if (a.rule.position !== b.rule.position) return a.rule.position - b.rule.position;
      const at = a.rule.createdAt ? new Date(a.rule.createdAt).getTime() : 0;
      const bt = b.rule.createdAt ? new Date(b.rule.createdAt).getTime() : 0;
      if (at !== bt) return at - bt;
      return a.index - b.index;
    })
    .map(({ rule }) => ({
      id: rule.id,
      conditions: rule.conditions,
      candidates: rule.candidates,
      handoff: rule.handoff,
      stopAfter: rule.stopAfter,
    }));
}

function presetMapFrom(presets: ImportPreset[]): Map<string, FirstReplyPreset> {
  const map = new Map<string, FirstReplyPreset>();
  for (const preset of presets) {
    if (preset.channel !== "sms" && preset.channel !== "email") {
      throw new Error(`unexpected preset channel "${preset.channel}" for ${preset.name}`);
    }
    if (!map.has(preset.name)) map.set(preset.name, { id: preset.id, channel: preset.channel });
  }
  for (const preset of presets) {
    if (preset.systemKey) map.set(preset.systemKey, { id: preset.id, channel: preset.channel as "sms" | "email" });
  }
  return map;
}

function parseConverted(rules: ImportRule[], presets: ImportPreset[]): AutomationSpec {
  const parsed = parseSpec(replyRulesToSpec(rules, presets));
  if (!parsed.ok) throw new Error(`converted spec failed parseSpec: ${JSON.stringify(parsed.issues)}`);
  return parsed.spec;
}

function stepSignature(step: ReplyStep): string {
  switch (step.type) {
    case "text":
    case "email":
      return `${step.type}|${step.presetId}|${step.variantId ?? null}`;
    case "wait":
      return `wait|${step.minutes}`;
    case "set_status":
      return `set_status|${step.relationshipStatus}`;
  }
}

/** One-line difference between legacy and engine results, or null when identical. */
function compareResult(
  legacy: ReturnType<typeof gatherCandidates>,
  engine: ReturnType<typeof engineCandidates>
): string | null {
  if (engine.handoff !== legacy.handoff) {
    return `handoff legacy=${legacy.handoff} engine=${engine.handoff}`;
  }
  if (engine.candidates.length !== legacy.candidates.length) {
    return `candidate count legacy=${legacy.candidates.length} engine=${engine.candidates.length}`;
  }
  for (let i = 0; i < legacy.candidates.length; i++) {
    const legacySteps = legacy.candidates[i].steps.map(stepSignature);
    const engineSteps = engine.candidates[i].steps.map(stepSignature);
    if (legacySteps.length !== engineSteps.length) {
      return `candidate ${i} step count legacy=${legacySteps.length} engine=${engineSteps.length}`;
    }
    for (let j = 0; j < legacySteps.length; j++) {
      if (legacySteps[j] !== engineSteps[j]) {
        return `candidate ${i} step ${j} legacy=${legacySteps[j]} engine=${engineSteps[j]}`;
      }
    }
    if (engine.candidates[i].ruleId !== AUTOMATION_ID) {
      return `candidate ${i} ruleId ${engine.candidates[i].ruleId} is not the automation id`;
    }
  }
  if (engine.ruleIds.some((id) => id !== AUTOMATION_ID)) {
    return `engine ruleIds ${JSON.stringify(engine.ruleIds)} are not automation ids`;
  }
  if ((engine.ruleIds.length > 0) !== (legacy.ruleIds.length > 0)) {
    return `ruleIds presence legacy=${JSON.stringify(legacy.ruleIds)} engine=${JSON.stringify(engine.ruleIds)}`;
  }
  return null;
}

function compareFacts(
  rules: ReplyRuleRow[],
  spec: AutomationSpec,
  presetMap: ReadonlyMap<string, FirstReplyPreset>,
  facts: ReplyFacts,
  mismatches: string[],
  maxMismatches: number,
  counter: { total: number }
): void {
  counter.total += 1;
  const legacy = gatherCandidates(rules, facts);
  const engine = engineCandidates(spec, replyFactsToFacts(facts, { confidence: 0.92 }), NOW, presetMap, AUTOMATION_ID);
  const diff = compareResult(legacy, engine);
  if (diff && mismatches.length < maxMismatches) {
    mismatches.push(`${diff}\n  facts=${JSON.stringify(facts)}`);
  }
}

function addEdges(target: Set<number>, values: number[], min: number, max: number): void {
  for (const value of values) {
    for (const candidate of [value - 1, value, value + 1]) {
      if (candidate >= min && candidate <= max) target.add(candidate);
    }
  }
}

test("legacy reply_rules and first_reply engineCandidates agree exhaustively", () => {
  const rules = activeRules(FIXTURE.rules);
  assert.ok(rules.length > 0, "fixture has no enabled first_reply rules");
  const spec = parseConverted(FIXTURE.rules, FIXTURE.presets);
  const presetMap = presetMapFrom(FIXTURE.presets);

  const marketsSet = new Set<string>();
  for (const key of FIXTURE.markets) marketsSet.add(key);
  for (const rule of rules) for (const key of rule.conditions.markets ?? []) marketsSet.add(key);
  const markets = [...marketsSet, null];

  const weekdayEdges = new Set<number>([0, 3, 6]);
  const localMinuteEdges = new Set<number>([0, 720, 1439]);
  const replyMinuteEdges = new Set<number | null>([null, 0, 30]);
  const usedPresetIds = new Set<string>();
  const usedVariantIds = new Set<string>();
  const ruleWeekdays: number[] = [];
  const ruleMinuteFrom: number[] = [];
  const ruleMinuteTo: number[] = [];
  const ruleMaxReply: number[] = [];
  for (const rule of rules) {
    for (const value of rule.conditions.weekdays ?? []) {
      ruleWeekdays.push(value);
      weekdayEdges.add(value);
    }
    if (rule.conditions.localMinuteFrom !== undefined) ruleMinuteFrom.push(rule.conditions.localMinuteFrom);
    if (rule.conditions.localMinuteTo !== undefined) ruleMinuteTo.push(rule.conditions.localMinuteTo);
    if (rule.conditions.maxReplyMinutes !== undefined) ruleMaxReply.push(rule.conditions.maxReplyMinutes);
    for (const id of rule.conditions.coldPresetIds ?? []) usedPresetIds.add(id);
    for (const id of rule.conditions.coldVariantIds ?? []) usedVariantIds.add(id);
  }
  addEdges(weekdayEdges, ruleWeekdays, 0, 6);
  addEdges(localMinuteEdges, ruleMinuteFrom, 0, 1439);
  addEdges(localMinuteEdges, ruleMinuteTo, 0, 1439);
  for (const value of ruleMaxReply) {
    for (const candidate of [value - 1, value, value + 1]) {
      if (candidate >= 0) replyMinuteEdges.add(candidate);
    }
  }

  const usedPreset = [...usedPresetIds][0] ?? "cold-preset-not-referenced-by-any-rule";
  let unusedPreset = "cold-preset-unused";
  while (usedPresetIds.has(unusedPreset) || unusedPreset === usedPreset) unusedPreset = `${unusedPreset}-x`;
  const usedVariant = [...usedVariantIds][0] ?? "cold-variant-not-referenced-by-any-rule";
  let unusedVariant = "cold-variant-unused";
  while (usedVariantIds.has(unusedVariant) || unusedVariant === usedVariant) unusedVariant = `${unusedVariant}-x`;
  const coldContexts = [
    { coldPresetId: usedPreset, coldVariantId: usedVariant },
    { coldPresetId: unusedPreset, coldVariantId: null },
  ];

  const booleanFields = [
    "bigBrokerage",
    "hasActiveListing",
    "newAgent",
    "hasPortfolioLink",
    "hasEmail",
    "messageHasEmail",
  ] as const;

  const mismatches: string[] = [];
  const counter = { total: 0 };
  const maxMismatches = 25;
  const weekdays = [...weekdayEdges].sort((a, b) => a - b);
  const localMinutes = [...localMinuteEdges].sort((a, b) => a - b);
  const replyMinutesValues = [...replyMinuteEdges].sort((a, b) => {
    if (a === null) return -1;
    if (b === null) return 1;
    return a - b;
  });

  for (const intent of REPLY_INTENTS) {
    for (const market of markets) {
      for (let mask = 0; mask < 1 << booleanFields.length; mask++) {
        const booleans = {} as Record<(typeof booleanFields)[number], boolean>;
        booleanFields.forEach((field, index) => {
          booleans[field] = (mask & (1 << index)) !== 0;
        });
        for (const weekday of weekdays) {
          for (const localMinute of localMinutes) {
            for (const replyMinutes of replyMinutesValues) {
              for (const cold of coldContexts) {
                const facts: ReplyFacts = {
                  intent,
                  market,
                  lineId: "line-under-test",
                  coldPresetId: cold.coldPresetId,
                  coldVariantId: cold.coldVariantId,
                  bigBrokerage: booleans.bigBrokerage,
                  hasActiveListing: booleans.hasActiveListing,
                  newAgent: booleans.newAgent,
                  hasPortfolioLink: booleans.hasPortfolioLink,
                  hasEmail: booleans.hasEmail,
                  messageHasEmail: booleans.messageHasEmail,
                  weekday,
                  localMinute,
                  replyMinutes,
                };
                compareFacts(rules, spec, presetMap, facts, mismatches, maxMismatches, counter);
              }
            }
          }
        }
      }
    }
  }

  console.log(
    `checked ${counter.total} fact combinations ` +
      `(${REPLY_INTENTS.length} intents × ${markets.length} markets × 64 boolean combos × ` +
      `${weekdays.length} weekdays × ${localMinutes.length} localMinutes × ${replyMinutesValues.length} replyMinutes × ` +
      `${coldContexts.length} cold ids): ${mismatches.length === 0 ? 0 : ">=" + mismatches.length} mismatches`
  );
  assert.deepEqual(
    mismatches,
    [],
    `${mismatches.length} mismatch(es) between legacy gatherCandidates and engineCandidates:\n${mismatches.join("\n")}`
  );
});

test("synthetic rules cover every condition field and non-stopAfter accumulation", () => {
  const presets: ImportPreset[] = [
    { id: "preset-text-1", name: "Synth Text One", systemKey: "synth_text_one", channel: "sms" },
    { id: "preset-email-1", name: "Synth Email One", systemKey: null, channel: "email" },
    { id: "preset-text-2", name: "Synth Text Two", systemKey: null, channel: "sms" },
  ];
  const rulesIn: ImportRule[] = [
    {
      id: "00000000-0000-4000-8000-000000000014",
      name: "Portland hands off",
      position: 5,
      enabled: true,
      flowStep: "first_reply",
      conditions: { markets: ["portland"] },
      candidates: [],
      handoff: true,
      stopAfter: true,
      createdAt: "2026-12-16T00:00:00Z",
    },
    {
      id: "00000000-0000-4000-8000-000000000011",
      name: "All fields, accumulates",
      position: 10,
      enabled: true,
      flowStep: "first_reply",
      conditions: {
        intents: ["send_examples", "asks_price"],
        markets: ["sacramento", "local"],
        lineIds: ["line-1"],
        coldPresetIds: ["cp-1"],
        coldVariantIds: ["cv-1"],
        bigBrokerage: true,
        hasActiveListing: true,
        newAgent: false,
        hasPortfolioLink: true,
        hasEmail: true,
        messageHasEmail: false,
        weekdays: [1, 2, 3],
        localMinuteFrom: 540,
        localMinuteTo: 1020,
        maxReplyMinutes: 120,
      },
      candidates: [
        {
          label: "Text, wait, warm",
          steps: [
            { type: "text", presetId: "preset-text-1" },
            { type: "wait", minutes: 15 },
            { type: "set_status", relationshipStatus: "warm" },
          ],
        },
        {
          label: "Email then text",
          steps: [
            { type: "email", presetId: "preset-email-1" },
            { type: "text", presetId: "preset-text-2" },
          ],
        },
      ],
      handoff: false,
      stopAfter: false,
      createdAt: "2026-12-16T00:00:00Z",
    },
    {
      id: "00000000-0000-4000-8000-000000000012",
      name: "Also accumulates",
      position: 20,
      enabled: true,
      flowStep: "first_reply",
      conditions: { intents: ["send_examples"], markets: ["sacramento"] },
      candidates: [
        {
          label: "Second rule text",
          steps: [{ type: "text", presetId: "preset-text-2" }],
        },
      ],
      handoff: false,
      stopAfter: false,
      createdAt: "2026-12-16T00:00:00Z",
    },
    {
      id: "00000000-0000-4000-8000-000000000013",
      name: "Stops with email",
      position: 30,
      enabled: true,
      flowStep: "first_reply",
      conditions: { intents: ["asks_price"], hasEmail: true },
      candidates: [
        {
          label: "Email + interested",
          steps: [
            { type: "email", presetId: "preset-email-1" },
            { type: "set_status", relationshipStatus: "interested" },
          ],
        },
      ],
      handoff: false,
      stopAfter: true,
      createdAt: "2026-12-16T00:00:00Z",
    },
    {
      id: "00000000-0000-4000-8000-000000000015",
      name: "Disabled rule is ignored",
      position: 50,
      enabled: false,
      flowStep: "first_reply",
      conditions: { intents: ["send_examples"] },
      candidates: [{ label: "Never", steps: [{ type: "text", presetId: "preset-text-2" }] }],
      handoff: true,
      stopAfter: true,
      createdAt: "2026-12-16T00:00:00Z",
    },
  ];

  const rules = activeRules(rulesIn);
  const spec = parseConverted(rulesIn, presets);
  const presetMap = presetMapFrom(presets);
  const baseFacts: ReplyFacts = {
    intent: "send_examples",
    market: "sacramento",
    lineId: "line-1",
    coldPresetId: "cp-1",
    coldVariantId: "cv-1",
    bigBrokerage: true,
    hasActiveListing: true,
    newAgent: false,
    hasPortfolioLink: true,
    hasEmail: true,
    messageHasEmail: false,
    weekday: 2,
    localMinute: 540,
    replyMinutes: 120,
  };

  const cases: ReplyFacts[] = [baseFacts];
  const tweak = (changes: Partial<ReplyFacts>) => cases.push({ ...baseFacts, ...changes });
  // Each condition field, both matching and failing sides.
  tweak({ intent: "asks_price" });
  tweak({ intent: "office_handles_it" });
  tweak({ market: "local" });
  tweak({ market: "portland" });
  tweak({ market: null });
  tweak({ lineId: "line-2" });
  tweak({ coldPresetId: "cp-2" });
  tweak({ coldPresetId: null });
  tweak({ coldVariantId: "cv-2" });
  tweak({ coldVariantId: null });
  tweak({ bigBrokerage: false });
  tweak({ hasActiveListing: false });
  tweak({ newAgent: true });
  tweak({ hasPortfolioLink: false });
  tweak({ hasEmail: false });
  tweak({ messageHasEmail: true });
  tweak({ weekday: 0 });
  tweak({ weekday: 1 });
  tweak({ weekday: 3 });
  tweak({ weekday: 6 });
  tweak({ localMinute: 539 });
  tweak({ localMinute: 540 });
  tweak({ localMinute: 1020 });
  tweak({ localMinute: 1021 });
  tweak({ localMinute: 0 });
  tweak({ localMinute: 1439 });
  tweak({ replyMinutes: null });
  tweak({ replyMinutes: 0 });
  tweak({ replyMinutes: 119 });
  tweak({ replyMinutes: 120 });
  tweak({ replyMinutes: 121 });
  // Combinations that accumulate 3 and 4 candidates / hit handoff then later rules.
  tweak({ market: "portland", intent: "asks_price", hasEmail: true });
  tweak({ intent: "asks_price", hasEmail: false });
  tweak({ market: "sacramento", intent: "send_examples", messageHasEmail: false });
  cases.push({
    ...baseFacts,
    intent: "asks_price",
    hasEmail: true,
    localMinute: 1020,
    replyMinutes: 120,
  });

  const mismatches: string[] = [];
  const counter = { total: 0 };
  for (const facts of cases) {
    compareFacts(rules, spec, presetMap, facts, mismatches, 10, counter);
  }
  console.log(`synthetic condition/accumulation cases: ${counter.total} checked, ${mismatches.length} mismatches`);
  assert.deepEqual(mismatches, [], mismatches.join("\n"));

  // Unrepresentable combinations fail during conversion with a clear message.
  assert.throws(
    () =>
      replyRulesToSpec(
        [
          {
            ...rulesIn[1],
            id: "00000000-0000-4000-8000-000000000099",
            name: "Handoff with candidates",
            conditions: { intents: ["send_examples"] },
            handoff: true,
            stopAfter: true,
          },
        ],
        presets
      ),
    /handoff rule and candidate/
  );
  assert.throws(
    () =>
      replyRulesToSpec(
        [
          {
            ...rulesIn[1],
            id: "00000000-0000-4000-8000-0000000000a1",
            name: "Five candidates",
            conditions: { intents: ["send_examples"] },
            candidates: [
              { label: "c1", steps: [{ type: "text", presetId: "preset-text-1" }] },
              { label: "c2", steps: [{ type: "text", presetId: "preset-text-1" }] },
              { label: "c3", steps: [{ type: "text", presetId: "preset-text-1" }] },
              { label: "c4", steps: [{ type: "text", presetId: "preset-text-1" }] },
              { label: "c5", steps: [{ type: "text", presetId: "preset-text-1" }] },
            ],
            handoff: false,
            stopAfter: false,
          },
          {
            ...rulesIn[3],
            id: "00000000-0000-4000-8000-0000000000a2",
            name: "Sixth candidate",
            conditions: { intents: ["send_examples"] },
            candidates: [{ label: "c6", steps: [{ type: "text", presetId: "preset-text-1" }] }],
            handoff: false,
            stopAfter: true,
          },
        ],
        presets
      ),
    /at most 5/
  );
});
