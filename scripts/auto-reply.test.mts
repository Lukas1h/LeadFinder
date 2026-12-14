// Tests for the auto-reply pipeline's pure logic. No DB, no Gemini, no sends.
// Run: npx tsx scripts/auto-reply.test.mts
import assert from "node:assert/strict";
import { shouldDoNotContact } from "../src/lib/autoReply/intents";
import { gatherCandidates, ruleMatches, type ReplyRuleRow } from "../src/lib/autoReply/rules";
import { renderCandidates } from "../src/lib/autoReply/render";
import {
  decideRun,
  localTime,
  moveIntoWindow,
  scheduleLive,
  scheduleWait,
  statusForMode,
  type SendWindow,
} from "../src/lib/autoReply/modes";
import { readReply } from "../src/lib/autoReply/read";
import { buildPickPrompt, pickCandidate } from "../src/lib/autoReply/pick";
import { newerInboundAfter, nextSegment } from "../src/lib/autoReply/steps";
import type {
  ExchangeMessage,
  MatchedCandidate,
  RenderStep,
  ReplyFacts,
  RenderedCandidate,
  RenderedReplyStep,
} from "../src/lib/autoReply/types";

let passed = 0;
const t = (name: string, fn: () => void | Promise<void>) => {
  return Promise.resolve()
    .then(fn)
    .then(() => {
      passed++;
      console.log(`ok - ${name}`);
    })
    .catch((err) => {
      console.error(`not ok - ${name}`);
      throw err;
    });
};

const FACTS: ReplyFacts = {
  intent: "send_examples",
  market: "sacramento",
  lineId: "line-1",
  coldPresetId: "preset-cold",
  coldVariantId: "variant-cold",
  bigBrokerage: false,
  hasActiveListing: true,
  newAgent: false,
  hasPortfolioLink: true,
  hasEmail: true,
  messageHasEmail: false,
  weekday: 2,
  localMinute: 600,
  replyMinutes: 8,
};

const TEXT_STEP = { type: "text" as const, presetId: "preset-reply", variantId: "variant-reply" };
const STATUS_STEP = { type: "set_status" as const, relationshipStatus: "warm" };

function rule(id: string, conditions: ReplyRuleRow["conditions"], extra: Partial<ReplyRuleRow> = {}): ReplyRuleRow {
  return {
    id,
    conditions,
    candidates: [{ label: `${id} candidate`, steps: [TEXT_STEP] }],
    handoff: false,
    stopAfter: false,
    ...extra,
  };
}

const EXCHANGE: ExchangeMessage[] = [
  {
    direction: "out",
    body: "Hey Sarah, I do real estate photography in the Sacramento area. Are you open to samples?",
    sentAt: new Date("2026-12-08T17:00:00Z"),
  },
  {
    direction: "in",
    body: "Sure, send some over!",
    sentAt: new Date("2026-12-08T17:08:00Z"),
  },
];

const WINDOW: SendWindow = {
  sendDays: [1, 2, 3, 4, 5],
  sendStartMinute: 540,
  sendEndMinute: 1020,
  timeZone: "America/Los_Angeles",
};

const RENDERED: RenderedCandidate[] = [
  {
    label: "Send samples",
    ruleId: "r1",
    steps: [
      { type: "text", presetId: "preset-reply", variantId: "variant-reply", text: "Happy to! Sending a few samples now." },
    ],
  },
];

const GOOD_READ = {
  intent: "send_examples" as const,
  confidence: 0.93,
  stop: false,
  hostile: false,
  email: null,
  contactName: null,
  contactPhone: null,
};

await t("rules match every set condition and ignore unset ones", () => {
  const conditions = {
    intents: ["send_examples"],
    markets: ["sacramento"],
    lineIds: ["line-1"],
    coldPresetIds: ["preset-cold"],
    coldVariantIds: ["variant-cold"],
    bigBrokerage: false,
    hasActiveListing: true,
    newAgent: false,
    hasPortfolioLink: true,
    hasEmail: true,
    messageHasEmail: false,
    weekdays: [2],
    localMinuteFrom: 540,
    localMinuteTo: 1020,
    maxReplyMinutes: 15,
  };
  assert.equal(ruleMatches(conditions, FACTS), true);
  assert.equal(ruleMatches({ ...conditions, bigBrokerage: true }, FACTS), false);
  assert.equal(ruleMatches({ ...conditions, intents: ["asks_price"] }, FACTS), false);
  assert.equal(ruleMatches({ ...conditions, weekdays: [1] }, FACTS), false);
  assert.equal(ruleMatches({ ...conditions, localMinuteFrom: 601 }, FACTS), false);
  assert.equal(ruleMatches({ ...conditions, maxReplyMinutes: 5 }, FACTS), false);
  assert.equal(ruleMatches({ ...conditions, messageHasEmail: true }, FACTS), false);
  // An unset condition is no constraint.
  assert.equal(ruleMatches({}, FACTS), true);
});

await t("gatherCandidates walks position order, adds matches and honours stopAfter/handoff", () => {
  const rules = [
    rule("r1", { intents: ["send_examples"] }),
    rule("r2", { markets: ["portland"] }),
    rule("r3", { intents: ["send_examples"] }, { handoff: true, stopAfter: true, candidates: [] }),
    rule("r4", { intents: ["send_examples"] }),
  ];
  const gathered = gatherCandidates(rules, FACTS);
  assert.deepEqual(gathered.ruleIds, ["r1", "r3"]);
  assert.equal(gathered.candidates.length, 1);
  assert.equal(gathered.candidates[0].ruleId, "r1");
  assert.equal(gathered.handoff, true);
});

await t("stop / hostile / not-interested-with-stop are do-not-contact", () => {
  assert.equal(shouldDoNotContact({ intent: "stop", stop: false, hostile: false }), true);
  assert.equal(shouldDoNotContact({ intent: "hostile", stop: false, hostile: false }), true);
  assert.equal(shouldDoNotContact({ intent: "other", stop: true, hostile: false }), true);
  assert.equal(shouldDoNotContact({ intent: "other", stop: false, hostile: true }), true);
  assert.equal(shouldDoNotContact({ intent: "not_interested", stop: true, hostile: false }), true);
  assert.equal(shouldDoNotContact({ intent: "not_interested", stop: false, hostile: false }), false);
});

await t("render drops a candidate whose step fails, and keeps the rest", async () => {
  const matched: MatchedCandidate[] = [
    { label: "Bad second step", ruleId: "r-bad", steps: [TEXT_STEP, { type: "set_status", relationshipStatus: "nonsense" }] },
    { label: "Good", ruleId: "r-good", steps: [TEXT_STEP, STATUS_STEP] },
  ];
  const renderStep: RenderStep = async (step) => {
    if (step.type === "text") {
      return { ok: true, step: { type: "text", presetId: step.presetId, variantId: step.variantId ?? null, text: "Hi" } };
    }
    if (step.type === "set_status") {
      return step.relationshipStatus === "warm"
        ? { ok: true, step: { type: "set_status", relationshipStatus: "warm" } }
        : { ok: false, error: "bad status" };
    }
    return { ok: false, error: "unexpected" };
  };
  const result = await renderCandidates(matched, renderStep);
  assert.equal(result.candidates.length, 1);
  assert.equal(result.candidates[0].label, "Good");
  assert.equal(result.dropped.length, 1);
  assert.equal(result.dropped[0].label, "Bad second step");
});

await t("render keeps wait steps and still drops a candidate whose message step fails", async () => {
  const matched: MatchedCandidate[] = [
    { label: "Waiting", ruleId: "r-wait", steps: [TEXT_STEP, { type: "wait", minutes: 10 }, TEXT_STEP] },
    {
      label: "Bad after wait",
      ruleId: "r-bad-wait",
      steps: [TEXT_STEP, { type: "wait", minutes: 10 }, { type: "email", presetId: "preset-email" }],
    },
    { label: "Bad wait", ruleId: "r-bad-wait-value", steps: [TEXT_STEP, { type: "wait", minutes: 0 }] },
  ];
  const renderedTexts: string[] = [];
  const renderStep: RenderStep = async (step) => {
    if (step.type === "email") return { ok: false, error: "No email address for this agent." };
    if (step.type === "set_status") return { ok: true, step: { type: "set_status", relationshipStatus: step.relationshipStatus } };
    const text = `Hi ${renderedTexts.length + 1}`;
    renderedTexts.push(text);
    return { ok: true, step: { type: "text", presetId: step.presetId, variantId: step.variantId ?? null, text } };
  };
  const result = await renderCandidates(matched, renderStep);
  assert.equal(result.candidates.length, 1);
  assert.equal(result.candidates[0].label, "Waiting");
  assert.deepEqual(
    result.candidates[0].steps.map((s) => s.type),
    ["text", "wait", "text"]
  );
  assert.deepEqual(result.candidates[0].steps[1], { type: "wait", minutes: 10 });
  assert.deepEqual(
    result.dropped.map((d) => d.label),
    ["Bad after wait", "Bad wait"]
  );
  // The injected renderer never saw a wait (one that reached it would throw):
  // two texts for "Waiting", one for each dropped candidate's first text.
  assert.equal(renderedTexts.length, 4);
});

await t("the pick prompt describes waits so Gemini can judge the flow", () => {
  const candidate: RenderedCandidate = {
    label: "Samples after a wait",
    ruleId: "r-wait",
    steps: [
      { type: "text", presetId: "preset-reply", variantId: null, text: "Thanks, I'll type something up and send it over in a few." },
      { type: "wait", minutes: 10 },
      { type: "text", presetId: "preset-sent", variantId: null, text: "Sent you an email!" },
    ],
  };
  const prompt = buildPickPrompt(EXCHANGE, [candidate]);
  assert.ok(prompt.includes("[waits 10 minutes]"));
});

await t("dispatch splits at a wait and resumes after it without resending", () => {
  const steps: RenderedReplyStep[] = [
    { type: "text", presetId: "preset-thanks", variantId: null, text: "Thanks, I'll type something up and send it over in a few." },
    { type: "wait", minutes: 10 },
    { type: "text", presetId: "preset-sent", variantId: null, text: "Sent you an email!" },
    { type: "text", presetId: "preset-site", variantId: null, text: "Here's my website…" },
  ];

  const first = nextSegment(steps, 0);
  assert.deepEqual(
    first.steps.map((s) => (s.type === "text" ? s.text : s.type)),
    ["Thanks, I'll type something up and send it over in a few."]
  );
  assert.deepEqual(first.wait, { minutes: 10, nextStep: 2 });

  // The run is parked with nextStep = 2; the resumed pass sends the rest.
  const second = nextSegment(steps, first.wait!.nextStep);
  assert.equal(second.wait, null);
  assert.deepEqual(
    second.steps.map((s) => (s.type === "text" ? s.text : s.type)),
    ["Sent you an email!", "Here's my website…"]
  );
  assert.ok(second.steps.every((step) => !first.steps.includes(step)));

  // Nothing left to run, and a wait-first flow still sends everything after it.
  assert.equal(nextSegment(steps, steps.length).steps.length, 0);
  const waitFirst = nextSegment([{ type: "wait", minutes: 5 }, ...steps.slice(1)], 0);
  assert.equal(waitFirst.steps.length, 0);
  assert.deepEqual(waitFirst.wait, { minutes: 5, nextStep: 1 });
});

await t("a wait is jittered ±20% and clamped into the line's send window", () => {
  const now = new Date("2026-12-08T12:00:00-08:00"); // Tuesday noon
  const low = scheduleWait(now, 10, WINDOW, () => 0);
  assert.equal(low.getTime() - now.getTime(), 8 * 60 * 1000);
  const mid = scheduleWait(now, 10, WINDOW, () => 0.5);
  assert.equal(mid.getTime() - now.getTime(), 10 * 60 * 1000);
  const high = scheduleWait(now, 10, WINDOW, () => 0.999999);
  assert.ok(high.getTime() - now.getTime() > 11.9 * 60 * 1000);
  assert.ok(high.getTime() - now.getTime() <= 12 * 60 * 1000);

  // 4:50pm Tuesday + 10 min is outside 9:00-17:00, so it moves to Wednesday 9:00.
  const late = new Date("2026-12-08T16:50:00-08:00");
  const clamped = scheduleWait(late, 10, WINDOW, () => 0.5);
  assert.equal(localTime(clamped, WINDOW.timeZone).minute, 540);
  assert.equal(localTime(clamped, WINDOW.timeZone).weekday, 3);
});

await t("a newer inbound during a wait cancels the resumed run", () => {
  const anchor = EXCHANGE[1].sentAt;
  // The run parked on a wait; the agent texts again before it resumes.
  const duringWait = new Date("2026-12-08T17:20:00Z");
  assert.equal(newerInboundAfter(anchor, duringWait), true);
  // No newer inbound: the resumed pass goes ahead.
  assert.equal(newerInboundAfter(anchor, null), false);
  assert.equal(newerInboundAfter(anchor, new Date("2026-12-08T17:00:00Z")), false);
});

await t("pick none / no candidates / low confidence / handoff all flag", () => {
  const base = {
    mode: "live",
    read: GOOD_READ,
    candidateCount: 1,
    handoff: false,
    now: new Date("2026-12-08T18:00:00Z"),
    window: WINDOW,
    random: () => 0,
  };
  assert.equal(decideRun({ ...base, pick: { choice: null, natural: false, reason: "None fit." } }).status, "flagged");
  assert.equal(decideRun({ ...base, candidateCount: 0, pick: null }).status, "flagged");
  assert.equal(
    decideRun({ ...base, read: { ...GOOD_READ, confidence: 0.4 }, pick: { choice: 0, natural: true, reason: "" } }).status,
    "flagged"
  );
  assert.equal(
    decideRun({ ...base, handoff: true, pick: { choice: 0, natural: true, reason: "" } }).status,
    "flagged"
  );
  assert.equal(
    decideRun({
      ...base,
      read: { ...GOOD_READ, intent: "stop", stop: true },
      pick: { choice: 0, natural: true, reason: "" },
    }).status,
    "do_not_contact"
  );
});

await t("a confident plain no is declined silently; an unsure one is flagged", () => {
  const base = {
    mode: "live",
    candidateCount: 1,
    handoff: false,
    now: new Date("2026-12-08T18:00:00Z"),
    window: WINDOW,
    random: () => 0,
    pick: { choice: 0, natural: true, reason: "" },
  };
  for (const intent of ["has_photographer_no", "not_interested"] as const) {
    assert.equal(decideRun({ ...base, read: { ...GOOD_READ, intent } }).status, "do_not_contact");
    assert.equal(decideRun({ ...base, read: { ...GOOD_READ, intent, confidence: 0.4 } }).status, "flagged");
  }
  assert.equal(decideRun({ ...base, read: GOOD_READ }).status, "scheduled");
});

await t("modes map to shadow / approval / scheduled, and live waits for the line window", () => {
  assert.equal(statusForMode("off"), null);
  assert.equal(statusForMode("shadow"), "shadow");
  assert.equal(statusForMode("approve"), "awaiting_approval");
  assert.equal(statusForMode("live"), "scheduled");

  // Tuesday 11pm in the line's zone: the 1-4 minute delay would land outside
  // 9:00-17:00, so it moves to Wednesday 9:00.
  const late = new Date("2026-12-08T23:00:00-08:00");
  const scheduled = scheduleLive(late, WINDOW, () => 0);
  assert.ok(scheduled.getTime() > late.getTime());
  assert.equal(localTime(scheduled, WINDOW.timeZone).minute, 540);
  assert.ok(WINDOW.sendDays.includes(localTime(scheduled, WINDOW.timeZone).weekday));
  assert.equal(moveIntoWindow(late, WINDOW).getTime(), scheduled.getTime());

  const inside = new Date("2026-12-08T12:00:00-08:00");
  assert.equal(moveIntoWindow(inside, WINDOW).getTime(), inside.getTime());

  const decision = decideRun({
    mode: "live",
    read: GOOD_READ,
    candidateCount: 1,
    handoff: false,
    pick: { choice: 0, natural: true, reason: "Fits." },
    now: late,
    window: WINDOW,
    random: () => 0,
  });
  assert.equal(decision.status, "scheduled");
  assert.ok(decision.scheduledFor);
  assert.equal(localTime(decision.scheduledFor, WINDOW.timeZone).minute, 540);
  assert.equal(decideRun({ mode: "shadow", read: GOOD_READ, candidateCount: 1, handoff: false, pick: { choice: 0, natural: true, reason: "" }, now: late, window: WINDOW }).status, "shadow");
  assert.equal(decideRun({ mode: "approve", read: GOOD_READ, candidateCount: 1, handoff: false, pick: { choice: 0, natural: true, reason: "" }, now: late, window: WINDOW }).status, "awaiting_approval");
});

await t("read parses Gemini's JSON through an injected call", async () => {
  const read = await readReply(EXCHANGE, {}, {
    call: async () =>
      JSON.stringify({
        intent: "send_examples",
        confidence: 0.91,
        stop: false,
        hostile: false,
        email: null,
        contactName: null,
        contactPhone: null,
      }),
  });
  assert.ok(read);
  assert.equal(read.intent, "send_examples");
  assert.equal(read.confidence, 0.91);
  assert.equal(read.stop, false);
});

await t("pick returns only an index or null through an injected call", async () => {
  const picked = await pickCandidate(EXCHANGE, RENDERED, {}, {
    call: async () => JSON.stringify({ choice: 0, natural: true, reason: "Direct answer." }),
  });
  assert.deepEqual(picked, { choice: 0, natural: true, reason: "Direct answer." });

  const none = await pickCandidate(EXCHANGE, RENDERED, {}, {
    call: async () => JSON.stringify({ choice: null, natural: false, reason: "Nothing fits." }),
  });
  assert.deepEqual(none, { choice: null, natural: false, reason: "Nothing fits." });
});

console.log(`\n${passed}/${passed} passed`);
