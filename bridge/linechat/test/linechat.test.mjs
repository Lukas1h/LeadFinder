import assert from "node:assert/strict";
import test from "node:test";

import { buildMessages, cleanOutput, INTRO_TEXT, markIntroduced, planOpener } from "../lib/prompt.mjs";
import { friendsNeedingFlag, isQuiet, markFlagged, recordInbound, recordOpener } from "../lib/quiet.mjs";
import { advancePlan, buildSlots, getOrCreateDayPlan } from "../lib/schedule.mjs";
import { chooseTopicKind, parseRssHeadlines, pickNewsHeadline } from "../lib/topics.mjs";

const LUKAS = "+15414303372";
const NOW = Date.parse("2026-12-27T00:00:00Z");
const FRIEND = "+15413750022";

test("slots: count, window, 35 min apart", () => {
  const slots = buildSlots({ day: "2026-12-27", count: 10, start: "09:30", end: "21:00" }).map(Date.parse);
  assert.equal(slots.length, 10);
  for (let i = 1; i < slots.length; i++) assert.ok(slots[i] - slots[i - 1] >= 35 * 60_000 - 1);
  const first = new Date(slots[0]).toLocaleString("en-US", { timeZone: "America/Los_Angeles", hour: "numeric", hour12: false });
  assert.ok(Number(first) >= 9);
});

test("plan is reused for the same day; missed slots are dropped, not bunched", () => {
  const { plan } = getOrCreateDayPlan(null, { day: "2026-12-27", openersPerDay: 10, lineChatsPerDay: 3 });
  const again = getOrCreateDayPlan(plan, { day: "2026-12-27" });
  assert.equal(again.created, false);
  const late = Date.parse(plan.friendSlots.at(-1)) + 60 * 60_000;
  const { due, dropped } = advancePlan(plan, late);
  assert.equal(due.friendSlots.length, 0);
  assert.equal(dropped.friendSlots.length, 10);
});

test("quiet after 2 unanswered texts, one flag, inbound resets", () => {
  const state = {};
  recordOpener(state, FRIEND);
  assert.equal(isQuiet(state, FRIEND), false);
  recordOpener(state, FRIEND);
  assert.equal(isQuiet(state, FRIEND), true);
  assert.deepEqual(friendsNeedingFlag(state), [FRIEND]);
  markFlagged(state, FRIEND);
  assert.deepEqual(friendsNeedingFlag(state), []);
  recordInbound(state, FRIEND);
  assert.equal(isQuiet(state, FRIEND), false);
});

test("intro goes first to a friend, never to Lukas", () => {
  const introduced = {};
  assert.deepEqual(planOpener({ linePhone: "+1916", friend: FRIEND, lukas: LUKAS, introduced }), { action: "intro", text: INTRO_TEXT });
  markIntroduced(introduced, "+1916", FRIEND);
  assert.equal(planOpener({ linePhone: "+1916", friend: FRIEND, lukas: LUKAS, introduced }).action, "model");
  assert.equal(planOpener({ linePhone: "+1951", friend: FRIEND, lukas: LUKAS, introduced }).action, "intro");
  assert.equal(planOpener({ linePhone: "+1916", friend: LUKAS, lukas: LUKAS, introduced: {} }).action, "model");
});

test("topics rotate; weather once per target per day; headlines never reused", () => {
  assert.notEqual(chooseTopicKind({ lastKind: "news" }), "news");
  const kind = chooseTopicKind({ lastKind: "fact", targetKey: "f", day: "d", weatherUsed: { f: "d" } });
  assert.equal(kind, "news");
  const xml = "<rss><item><title>Keith Allen Peterson obituary - Funeral Home</title></item><item><title>Clackamas Varsity Football @ Roseburg - MaxPreps</title></item><item><title>New footbridge opens over the river downtown - News Review</title><pubDate>Sat, 26 Dec 2026 10:00:00 GMT</pubDate><pubDate>Sat, 26 Dec 2026 10:00:00 GMT</pubDate></item><item><title>Old story about the county fair - KPIC</title><pubDate>Fri, 25 Dec 2026 10:00:00 GMT</pubDate></item></rss>";
  assert.equal(parseRssHeadlines(xml).length, 4);
  assert.equal(pickNewsHeadline(xml, [], NOW), "New footbridge opens over the river downtown");
  assert.equal(pickNewsHeadline(xml, ["New footbridge opens over the river downtown"], NOW), "Old story about the county fair");
  assert.equal(pickNewsHeadline(xml, ["New footbridge opens over the river downtown", "Old story about the county fair"], NOW), null);
});

test("model input is only the one thread; output is cleaned", () => {
  const thread = [
    { direction: "in", body: "hey" },
    { direction: "out", body: "yo" },
  ];
  const messages = buildMessages({ name: "Mike", thread, mode: "reply" });
  assert.equal(messages.length, 3);
  assert.match(messages[0].content, /You are Mike/);
  assert.deepEqual(messages.slice(1).map((m) => m.role), ["user", "assistant"]);
  assert.equal(cleanOutput('<think>hmm</think> "sup man"\n'), "sup man");
  assert.equal(cleanOutput("x".repeat(500)).length, 300);
});
