// Tests for the automation engine's pure logic: conditions, facts, walk,
// describe helpers and parseSpec. No DB, no sends.
// Run: npx tsx --test scripts/automation-engine.test.mts
import { test } from "node:test";
import assert from "node:assert/strict";
import { evalCondition, describeCondition } from "../src/lib/automations/conditions";
import { BASE_FACTS, factDefsFor } from "../src/lib/automations/facts";
import { walk, describeNode } from "../src/lib/automations/interpreter";
import { waitMs, parseSpec, type AutomationSpec } from "../src/lib/automations/spec";
import type { Condition, FactDef, Facts } from "../src/lib/automations/spec";

const NOW = new Date("2026-12-16T18:30:00Z");

const FACTS: Facts = {
  relationshipStatus: "warm",
  market: "sacramento",
  daysSinceLastOutbound: 5,
  daysSinceLastInbound: null,
  everReplied: false,
  showcase: true,
  shootMiles: 12.5,
  trigger: "near_shoot",
  zero: 0,
  empty: "",
};

test("eq / neq", () => {
  assert.equal(evalCondition({ fact: "relationshipStatus", op: "eq", value: "warm" }, FACTS), true);
  assert.equal(evalCondition({ fact: "relationshipStatus", op: "eq", value: "cold" }, FACTS), false);
  assert.equal(evalCondition({ fact: "daysSinceLastOutbound", op: "eq", value: 5 }, FACTS), true);
  assert.equal(evalCondition({ fact: "relationshipStatus", op: "neq", value: "cold" }, FACTS), true);
  assert.equal(evalCondition({ fact: "relationshipStatus", op: "neq", value: "warm" }, FACTS), false);
  // Missing fact: eq false, neq true.
  assert.equal(evalCondition({ fact: "nope", op: "eq", value: "warm" }, FACTS), false);
  assert.equal(evalCondition({ fact: "nope", op: "neq", value: "warm" }, FACTS), true);
  assert.equal(evalCondition({ fact: "daysSinceLastInbound", op: "eq", value: 3 }, FACTS), false);
  assert.equal(evalCondition({ fact: "daysSinceLastInbound", op: "neq", value: 3 }, FACTS), true);
});

test("in / nin need an array and treat missing as false / true", () => {
  const inStatus: Condition = { fact: "relationshipStatus", op: "in", value: ["warm", "interested"] };
  assert.equal(evalCondition(inStatus, FACTS), true);
  assert.equal(evalCondition({ fact: "relationshipStatus", op: "in", value: ["cold", "declined"] }, FACTS), false);
  assert.equal(evalCondition({ fact: "relationshipStatus", op: "in", value: "warm" }, FACTS), false);
  assert.equal(evalCondition({ fact: "nope", op: "in", value: ["warm"] }, FACTS), false);

  assert.equal(evalCondition({ fact: "relationshipStatus", op: "nin", value: ["cold", "declined"] }, FACTS), true);
  assert.equal(evalCondition({ fact: "relationshipStatus", op: "nin", value: ["warm"] }, FACTS), false);
  assert.equal(evalCondition({ fact: "nope", op: "nin", value: ["warm"] }, FACTS), true);
  assert.equal(evalCondition({ fact: "relationshipStatus", op: "nin", value: "warm" }, FACTS), false);
});

test("numeric comparisons compare numerically and reject non-numbers", () => {
  assert.equal(evalCondition({ fact: "shootMiles", op: "gt", value: 10 }, FACTS), true);
  assert.equal(evalCondition({ fact: "shootMiles", op: "gt", value: 12.5 }, FACTS), false);
  assert.equal(evalCondition({ fact: "shootMiles", op: "gte", value: 12.5 }, FACTS), true);
  assert.equal(evalCondition({ fact: "shootMiles", op: "lt", value: 13 }, FACTS), true);
  assert.equal(evalCondition({ fact: "shootMiles", op: "lte", value: 12.5 }, FACTS), true);
  assert.equal(evalCondition({ fact: "shootMiles", op: "lt", value: "13" }, FACTS), false);
  assert.equal(evalCondition({ fact: "relationshipStatus", op: "gt", value: 0 }, FACTS), false);
  assert.equal(evalCondition({ fact: "nope", op: "lte", value: 100 }, FACTS), false);
  assert.equal(evalCondition({ fact: "daysSinceLastInbound", op: "lt", value: 30 }, FACTS), false);
});

test("exists / missing use key presence and non-null", () => {
  assert.equal(evalCondition({ fact: "relationshipStatus", op: "exists" }, FACTS), true);
  assert.equal(evalCondition({ fact: "daysSinceLastInbound", op: "exists" }, FACTS), false); // present but null
  assert.equal(evalCondition({ fact: "nope", op: "exists" }, FACTS), false);
  assert.equal(evalCondition({ fact: "relationshipStatus", op: "missing" }, FACTS), false);
  assert.equal(evalCondition({ fact: "daysSinceLastInbound", op: "missing" }, FACTS), true);
  assert.equal(evalCondition({ fact: "nope", op: "missing" }, FACTS), true);
});

test("truthy / falsy follow JS truthiness, missing is falsy", () => {
  assert.equal(evalCondition({ fact: "showcase", op: "truthy" }, FACTS), true);
  assert.equal(evalCondition({ fact: "everReplied", op: "truthy" }, FACTS), false);
  assert.equal(evalCondition({ fact: "zero", op: "truthy" }, FACTS), false);
  assert.equal(evalCondition({ fact: "empty", op: "truthy" }, FACTS), false);
  assert.equal(evalCondition({ fact: "nope", op: "truthy" }, FACTS), false);

  assert.equal(evalCondition({ fact: "zero", op: "falsy" }, FACTS), true);
  assert.equal(evalCondition({ fact: "empty", op: "falsy" }, FACTS), true);
  assert.equal(evalCondition({ fact: "everReplied", op: "falsy" }, FACTS), true);
  assert.equal(evalCondition({ fact: "showcase", op: "falsy" }, FACTS), false);
  assert.equal(evalCondition({ fact: "nope", op: "falsy" }, FACTS), true);
  assert.equal(evalCondition({ fact: "daysSinceLastInbound", op: "falsy" }, FACTS), true);
});

test("all / any / not combine conditions", () => {
  const all: Condition = {
    all: [
      { fact: "showcase", op: "truthy" },
      { fact: "relationshipStatus", op: "in", value: ["warm", "interested"] },
      { fact: "shootMiles", op: "lte", value: 25 },
    ],
  };
  assert.equal(evalCondition(all, FACTS), true);
  assert.equal(
    evalCondition({ all: [...(all as { all: Condition[] }).all, { fact: "nope", op: "exists" }] }, FACTS),
    false
  );

  assert.equal(
    evalCondition({ any: [{ fact: "nope", op: "exists" }, { fact: "trigger", op: "eq", value: "near_shoot" }] }, FACTS),
    true
  );
  assert.equal(evalCondition({ any: [{ fact: "nope", op: "exists" }, { fact: "everReplied", op: "truthy" }] }, FACTS), false);

  assert.equal(evalCondition({ not: { fact: "everReplied", op: "truthy" } }, FACTS), true);
  assert.equal(evalCondition({ not: { all: [{ fact: "showcase", op: "truthy" }, { fact: "nope", op: "exists" }] } }, FACTS), true);
  // Nested not inside any.
  assert.equal(
    evalCondition({ any: [{ not: { fact: "relationshipStatus", op: "eq", value: "cold" } }] }, FACTS),
    true
  );
});

test("BASE_FACTS and factDefsFor merge and reject base collisions", () => {
  assert.equal(BASE_FACTS.length, 10);
  assert.deepEqual(
    BASE_FACTS.map((f) => f.name),
    [
      "relationshipStatus",
      "market",
      "daysSinceLastOutbound",
      "daysSinceLastInbound",
      "everReplied",
      "automatedSendsBefore",
      "hasActiveListing",
      "bigBrokerage",
      "newAgent",
      "weekday",
    ]
  );
  const status = BASE_FACTS.find((f) => f.name === "relationshipStatus");
  assert.deepEqual(status?.values, ["cold", "warm", "interested", "worked_once", "regular", "declined", "ignored"]);

  const sourceFact: FactDef = { name: "showcase", type: "boolean", description: "Showcase tier" };
  const defs = factDefsFor([sourceFact]);
  assert.equal(defs.size, BASE_FACTS.length + 1);
  assert.equal(defs.get("showcase"), sourceFact);
  assert.equal(defs.get("market")?.type, "string");

  assert.throws(() => factDefsFor([{ name: "market", type: "string", description: "clash" }]), /reuses a base fact name/);
});

function spec(input: unknown): AutomationSpec {
  const parsed = parseSpec(input);
  assert.equal(parsed.ok, true, parsed.ok ? "" : JSON.stringify(parsed.issues));
  if (!parsed.ok) throw new Error("unreachable");
  return parsed.spec;
}

test("walk evaluates fromNode, branches through nested filters, collects set_status, stops at send", () => {
  const s = spec({
    trigger: { source: "cold_follow_up" },
    start: "is_showcase",
    nodes: {
      is_showcase: { type: "filter", when: { fact: "showcase", op: "truthy" }, yes: "mark_warm", no: "end_soft" },
      mark_warm: { type: "set_status", status: "warm", next: "check_market" },
      check_market: {
        type: "filter",
        when: {
          all: [
            { fact: "market", op: "in", value: ["sacramento", "portland"] },
            { not: { fact: "bigBrokerage", op: "truthy" } },
          ],
        },
        yes: "send_showcase",
        no: "end_market",
      },
      send_showcase: {
        type: "send",
        messages: [{ template: "Cold follow-up: shot one near you" }, { template: "Cold pitch: showcase" }],
        feed: "cold_showcase",
        next: "end_done",
      },
      end_soft: { type: "end" },
      end_market: { type: "end" },
      end_done: { type: "end" },
    },
  });

  const yes = walk(s, s.start, FACTS, NOW);
  assert.deepEqual(yes.stop, { kind: "send", node: "send_showcase" });
  assert.deepEqual(yes.statusChanges, [{ node: "mark_warm", status: "warm" }]);
  assert.deepEqual(
    yes.trace.map((e) => [e.node, e.outcome]),
    [
      ["is_showcase", "yes"],
      ["mark_warm", "status"],
      ["check_market", "yes"],
      ["send_showcase", "enter"],
    ]
  );
  assert.ok(yes.trace.every((e) => e.at === NOW.toISOString()));

  // Starting on a filter evaluates that node itself.
  const fromFilter = walk(s, "check_market", { ...FACTS, market: "boise" }, NOW);
  assert.deepEqual(fromFilter.stop, { kind: "end", node: "end_market" });
  assert.deepEqual(
    fromFilter.trace.map((e) => [e.node, e.outcome]),
    [
      ["check_market", "no"],
      ["end_market", "end"],
    ]
  );
  assert.deepEqual(fromFilter.statusChanges, []);

  // show=false takes the nested no branch.
  const no = walk(s, "is_showcase", { ...FACTS, showcase: false }, NOW);
  assert.deepEqual(no.stop, { kind: "end", node: "end_soft" });
  assert.deepEqual(no.trace.map((e) => e.outcome), ["no", "end"]);
});

test("walk collects multiple set_status nodes in order", () => {
  const s = spec({
    trigger: { source: "test" },
    start: "s1",
    nodes: {
      s1: { type: "set_status", status: "warm", next: "s2" },
      s2: { type: "set_status", status: "interested", next: "send_it" },
      send_it: { type: "send", messages: [{ template: "A" }], feed: "cold_soft", next: "done" },
      done: { type: "end" },
    },
  });
  const result = walk(s, "s1", {}, NOW);
  assert.deepEqual(result.stop, { kind: "send", node: "send_it" });
  assert.deepEqual(result.statusChanges, [
    { node: "s1", status: "warm" },
    { node: "s2", status: "interested" },
  ]);
  assert.deepEqual(result.trace.map((e) => e.outcome), ["status", "status", "enter"]);
});

test("walk computes wait ms and stops at wait / handoff / end", () => {
  const s2 = spec({
    trigger: { source: "test" },
    start: "pause",
    nodes: {
      pause: { type: "wait", days: 3, hours: 4, next: "send_later" },
      send_later: { type: "send", messages: [{ template: "A" }], feed: "cold_soft", next: "done" },
      done: { type: "end" },
    },
  });
  const waited = walk(s2, "pause", {}, NOW);
  assert.deepEqual(waited.stop, { kind: "wait", node: "pause", ms: 3 * 86_400_000 + 4 * 3_600_000 });
  assert.deepEqual(waited.trace.map((e) => [e.node, e.outcome]), [["pause", "enter"]]);
  assert.equal(waited.statusChanges.length, 0);

  const s3 = spec({
    trigger: { source: "test" },
    start: "hours_only",
    nodes: {
      hours_only: { type: "wait", hours: 6, next: "send_after_hours" },
      send_after_hours: { type: "send", messages: [{ template: "B" }], feed: "cold_soft", next: "done" },
      done: { type: "end" },
    },
  });
  // wait is a stop, so the send after it isn't reached until resume.
  const waitedHours = walk(s3, "hours_only", {}, NOW);
  assert.deepEqual(waitedHours.stop, { kind: "wait", node: "hours_only", ms: 6 * 3_600_000 });
  const afterWait = walk(s3, "send_after_hours", {}, NOW);
  assert.deepEqual(afterWait.stop, { kind: "send", node: "send_after_hours" });

  const s4 = spec({
    trigger: { source: "test" },
    start: "maybe",
    nodes: {
      maybe: { type: "filter", when: { fact: "showcase", op: "truthy" }, yes: "hand_off", no: "send_it" },
      hand_off: { type: "handoff", reason: "agent asked for a call" },
      send_it: { type: "send", messages: [{ template: "A" }], feed: "cold_soft", next: "done" },
      done: { type: "end" },
    },
  });
  const handed = walk(s4, "maybe", FACTS, NOW);
  assert.deepEqual(handed.stop, { kind: "handoff", node: "hand_off", reason: "agent asked for a call" });
  assert.deepEqual(handed.trace.map((e) => [e.node, e.outcome]), [["maybe", "yes"], ["hand_off", "enter"]]);
});

test("walk throws on a missing node id and after 100 steps", () => {
  const s = spec({
    trigger: { source: "test" },
    start: "send_it",
    nodes: {
      send_it: { type: "send", messages: [{ template: "A" }], feed: "cold_soft", next: "done" },
      done: { type: "end" },
    },
  });
  assert.throws(() => walk(s, "ghost", {}, NOW), /no node "ghost"/);

  const broken = {
    trigger: { source: "test", everyMinutes: 60 },
    limits: { maxEnrollPerDay: 10, quietDays: 7, once: "item", markets: [] },
    start: "a",
    nodes: { a: { type: "filter", when: { fact: "x", op: "truthy" }, yes: "ghost", no: "a" } },
  } as AutomationSpec;
  assert.throws(() => walk(broken, "a", { x: true }, NOW), /no node "ghost"/);

  const loop = {
    trigger: { source: "test", everyMinutes: 60 },
    limits: { maxEnrollPerDay: 10, quietDays: 7, once: "item", markets: [] },
    start: "loop",
    nodes: { loop: { type: "filter", when: { fact: "x", op: "truthy" }, yes: "loop", no: "loop" } },
  } as AutomationSpec;
  assert.throws(() => walk(loop, "loop", { x: true }, NOW), /100 steps/);
});

test("describeCondition and describeNode produce one-line summaries", () => {
  assert.equal(
    describeCondition({ fact: "relationshipStatus", op: "in", value: ["warm", "interested"] }),
    "relationshipStatus in warm, interested"
  );
  assert.equal(
    describeCondition({ fact: "showcase", op: "truthy" }),
    "showcase truthy"
  );
  assert.equal(
    describeCondition({ fact: "trigger", op: "eq", value: "near_shoot" }),
    "trigger eq near_shoot"
  );
  assert.equal(
    describeCondition({ all: [{ fact: "showcase", op: "truthy" }, { fact: "market", op: "exists" }] }),
    "all of (showcase truthy; market exists)"
  );
  assert.equal(
    describeCondition({ any: [{ fact: "a", op: "eq", value: 1 }, { fact: "b", op: "missing" }] }),
    "any of (a eq 1; b missing)"
  );
  assert.equal(describeCondition({ not: { fact: "everReplied", op: "truthy" } }), "not (everReplied truthy)");

  assert.equal(describeNode({ type: "filter", when: { fact: "showcase", op: "truthy" }, yes: "a", no: "b" }), "showcase truthy?");
  assert.equal(
    describeNode({ type: "send", messages: [{ template: "Cold pitch: soft" }], feed: "cold_soft", next: "done" }),
    'Send "Cold pitch: soft" → cold_soft'
  );
  assert.equal(
    describeNode({
      type: "send",
      messages: [{ template: "A" }, { template: "B" }],
      feed: "f",
      next: "done",
    }),
    'Send "A" + "B" → f'
  );
  assert.equal(describeNode({ type: "wait", days: 3, next: "done" }), "Wait 3 days");
  assert.equal(describeNode({ type: "wait", days: 1, hours: 2, next: "done" }), "Wait 1 day 2 hours");
  assert.equal(describeNode({ type: "wait", minutes: 45, next: "done" }), "Wait 45 minutes");
  assert.equal(describeNode({ type: "wait", days: 1, hours: 2, minutes: 1, next: "done" }), "Wait 1 day 2 hours 1 minute");
  assert.equal(describeNode({ type: "set_status", status: "warm", next: "done" }), "Set status warm");
  assert.equal(describeNode({ type: "handoff", reason: "asked for a call" }), "Hand off: asked for a call");
  assert.equal(describeNode({ type: "end" }), "End");
  assert.equal(
    describeNode({ type: "choose", candidates: [{ label: "A", next: "a" }, { label: "B", next: "b" }] }),
    "Choose the most natural of: A / B"
  );
  assert.equal(
    describeNode({ type: "send", messages: [{ fromFact: "officeTemplate" }], next: "done" }),
    "Send the template in officeTemplate"
  );
  assert.equal(
    describeNode({ type: "send", messages: [{ fromFact: "officeTemplate" }], feed: "cold_soft", next: "done" }),
    "Send the template in officeTemplate → cold_soft"
  );
});

test("walk stops at choose with enter trace and candidates", () => {
  const s = spec({
    trigger: { source: "first_reply" },
    start: "is_question",
    nodes: {
      is_question: { type: "filter", when: { fact: "fact", op: "truthy" }, yes: "pick", no: "done" },
      pick: {
        type: "choose",
        candidates: [
          { label: "answer", next: "send_answer" },
          { label: "handoff", next: "hand_off" },
        ],
      },
      send_answer: { type: "send", messages: [{ template: "Answer" }], next: "done" },
      hand_off: { type: "handoff", reason: "unsure" },
      done: { type: "end" },
    },
  });
  const result = walk(s, "is_question", { fact: true }, NOW);
  assert.deepEqual(result.stop, {
    kind: "choose",
    node: "pick",
    candidates: [
      { label: "answer", next: "send_answer" },
      { label: "handoff", next: "hand_off" },
    ],
  });
  assert.deepEqual(result.trace.map((e) => [e.node, e.outcome]), [
    ["is_question", "yes"],
    ["pick", "enter"],
  ]);
});

test("wait minutes use waitMs and are part of the stop", () => {
  assert.equal(waitMs({ minutes: 45 }), 45 * 60_000);
  assert.equal(waitMs({ days: 1, hours: 2, minutes: 3 }), 86_400_000 + 2 * 3_600_000 + 3 * 60_000);
  const s = spec({
    trigger: { source: "test" },
    start: "pause",
    nodes: {
      pause: { type: "wait", minutes: 15, next: "send_later" },
      send_later: { type: "send", messages: [{ template: "A" }], feed: "f", next: "done" },
      done: { type: "end" },
    },
  });
  const result = walk(s, "pause", {}, NOW);
  assert.deepEqual(result.stop, { kind: "wait", node: "pause", ms: 15 * 60_000 });
  assert.deepEqual(result.trace.map((e) => [e.node, e.outcome]), [["pause", "enter"]]);
});

function issueMessages(result: ReturnType<typeof parseSpec>): string[] {
  assert.equal(result.ok, false);
  return result.ok ? [] : result.issues.map((i) => i.message);
}

test("parseSpec rejects cycles, missing edge targets, unreachable nodes and no-send specs", () => {
  const cycle = parseSpec({
    trigger: { source: "test" },
    start: "a",
    nodes: {
      a: { type: "filter", when: { fact: "showcase", op: "truthy" }, yes: "b", no: "send_it" },
      b: { type: "filter", when: { fact: "showcase", op: "truthy" }, yes: "a", no: "done" },
      send_it: { type: "send", messages: [{ template: "A" }], feed: "f", next: "done" },
      done: { type: "end" },
    },
  });
  assert.ok(issueMessages(cycle).some((m) => /cycle/.test(m)), JSON.stringify(issueMessages(cycle)));

  const missingTarget = parseSpec({
    trigger: { source: "test" },
    start: "a",
    nodes: {
      a: { type: "filter", when: { fact: "showcase", op: "truthy" }, yes: "ghost", no: "send_it" },
      send_it: { type: "send", messages: [{ template: "A" }], feed: "f", next: "done" },
      done: { type: "end" },
    },
  });
  assert.ok(issueMessages(missingTarget).some((m) => /no node "ghost"/.test(m)), JSON.stringify(issueMessages(missingTarget)));

  const missingStart = parseSpec({
    trigger: { source: "test" },
    start: "ghost",
    nodes: {
      send_it: { type: "send", messages: [{ template: "A" }], feed: "f", next: "done" },
      done: { type: "end" },
    },
  });
  assert.ok(issueMessages(missingStart).some((m) => /no node "ghost"/.test(m)));

  const unreachable = parseSpec({
    trigger: { source: "test" },
    start: "send_it",
    nodes: {
      send_it: { type: "send", messages: [{ template: "A" }], feed: "f", next: "done" },
      done: { type: "end" },
      orphan: { type: "end" },
    },
  });
  assert.ok(issueMessages(unreachable).some((m) => /unreachable/.test(m)), JSON.stringify(issueMessages(unreachable)));

  const noSend = parseSpec({
    trigger: { source: "test" },
    start: "a",
    nodes: {
      a: { type: "filter", when: { fact: "showcase", op: "truthy" }, yes: "done", no: "done" },
      done: { type: "end" },
    },
  });
  assert.ok(issueMessages(noSend).some((m) => /at least one send/.test(m)), JSON.stringify(issueMessages(noSend)));
});

test("parseSpec accepts the cold-follow-up seed from the design doc", () => {
  const coldFollowUp = {
    trigger: { source: "cold_follow_up", everyMinutes: 60 },
    limits: { maxEnrollPerDay: 15, quietDays: 21, once: "agent", markets: [] },
    start: "route_trigger",
    nodes: {
      route_trigger: {
        type: "filter",
        label: "Shoot trigger?",
        when: {
          any: [
            { fact: "trigger", op: "eq", value: "near_shoot" },
            { fact: "trigger", op: "eq", value: "in_area" },
          ],
        },
        yes: "is_showcase",
        no: "route_new_listing",
      },
      route_new_listing: {
        type: "filter",
        when: { fact: "trigger", op: "eq", value: "new_listing" },
        yes: "is_showcase_new",
        no: "done",
      },
      is_showcase: {
        type: "filter",
        when: { fact: "showcase", op: "truthy" },
        yes: "send_showcase",
        no: "send_soft",
      },
      is_showcase_new: {
        type: "filter",
        when: { fact: "showcase", op: "truthy" },
        yes: "send_new_listing_showcase",
        no: "send_new_listing_soft",
      },
      send_showcase: {
        type: "send",
        messages: [{ template: "Cold follow-up: shot one near you" }, { template: "Cold pitch: showcase" }],
        feed: "cold_showcase",
        next: "done",
      },
      send_soft: {
        type: "send",
        messages: [{ template: "Cold follow-up: shot one near you" }, { template: "Cold pitch: soft" }],
        feed: "cold_soft",
        next: "done",
      },
      send_new_listing_showcase: {
        type: "send",
        messages: [{ template: "Cold follow-up: new listing" }, { template: "Cold pitch: showcase" }],
        feed: "cold_showcase",
        next: "done",
      },
      send_new_listing_soft: {
        type: "send",
        messages: [{ template: "Cold follow-up: new listing" }, { template: "Cold pitch: soft" }],
        feed: "cold_soft",
        next: "done",
      },
      done: { type: "end" },
    },
  };
  const parsed = parseSpec(coldFollowUp);
  assert.equal(parsed.ok, true, parsed.ok ? "" : JSON.stringify(parsed.issues));
  if (!parsed.ok) return;
  assert.equal(parsed.spec.trigger.source, "cold_follow_up");
  assert.equal(parsed.spec.limits.maxEnrollPerDay, 15);
  assert.equal(parsed.spec.limits.quietDays, 21);
  assert.equal(parsed.spec.limits.once, "agent");
  assert.equal(parsed.spec.start, "route_trigger");
});
