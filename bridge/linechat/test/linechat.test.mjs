import assert from "node:assert/strict";
import test from "node:test";

import { buildMessages, cleanOutput, INTRO_TEXT, markIntroduced, planOpener } from "../lib/prompt.mjs";
import { flagPayload, friendsNeedingFlag, isQuiet, markFlagged, recordInbound, recordOpener } from "../lib/quiet.mjs";
import { advancePlan, buildSlots, getOrCreateDayPlan } from "../lib/schedule.mjs";
import {
  chooseTopicKind,
  extractArticleSummary,
  isFitHeadline,
  isFriendlyNews,
  parseRssHeadlines,
  parseRssItems,
  pickNewsHeadline,
  pickNewsStory,
  recentThreadContext,
  rememberThreadContext,
  resolveGoogleNewsUrl,
  TOPIC_KINDS,
} from "../lib/topics.mjs";

const LUKAS = "+15414303372";
const NOW = Date.parse("2026-12-27T00:00:00Z");
const FRIEND = "+15413750022";
const LINE_A = "11111111-1111-4111-8111-111111111111";
const LINE_B = "22222222-2222-4222-8222-222222222222";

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

test("quiet is per friend+line: one text each from two lines does not pause either", () => {
  const state = {};
  recordOpener(state, FRIEND, "2026-12-27T00:00:00Z", LINE_A);
  recordOpener(state, FRIEND, "2026-12-27T00:01:00Z", LINE_B);
  assert.equal(isQuiet(state, FRIEND, LINE_A), false);
  assert.equal(isQuiet(state, FRIEND, LINE_B), false);
  assert.deepEqual(friendsNeedingFlag(state), []);
});

test("two unanswered texts from one line pause only that line; flag once per pause", () => {
  const state = {};
  recordOpener(state, FRIEND, "2026-12-27T00:00:00Z", LINE_A);
  recordOpener(state, FRIEND, "2026-12-27T00:01:00Z", LINE_A);
  assert.equal(isQuiet(state, FRIEND, LINE_A), true);
  assert.equal(isQuiet(state, FRIEND, LINE_B), false);

  // Another line can still text the same friend without being paused.
  recordOpener(state, FRIEND, "2026-12-27T00:02:00Z", LINE_B);
  assert.equal(isQuiet(state, FRIEND, LINE_B), false);

  assert.deepEqual(friendsNeedingFlag(state), [{ friend: FRIEND, lineId: LINE_A }]);
  markFlagged(state, FRIEND, LINE_A);
  assert.deepEqual(friendsNeedingFlag(state), []);
  const payload = flagPayload(state, FRIEND, LINE_A);
  assert.equal(payload.handle, FRIEND);
  assert.equal(payload.lineId, LINE_A);
  assert.equal(payload.sentSinceReply, 2);

  // More texts while already paused for this pair don't re-flag every tick.
  recordOpener(state, FRIEND, "2026-12-27T00:03:00Z", LINE_A);
  assert.equal(isQuiet(state, FRIEND, LINE_A), true);
  assert.deepEqual(friendsNeedingFlag(state), []);
});

test("reply to the paused line clears that line's count and pause", () => {
  const state = {};
  recordOpener(state, FRIEND, "2026-12-27T00:00:00Z", LINE_A);
  recordOpener(state, FRIEND, "2026-12-27T00:01:00Z", LINE_A);
  markFlagged(state, FRIEND, LINE_A);
  recordInbound(state, FRIEND, "2026-12-27T00:02:00Z", LINE_A);
  assert.equal(isQuiet(state, FRIEND, LINE_A), false);
  assert.equal(flagPayload(state, FRIEND, LINE_A).lastInboundAt, "2026-12-27T00:02:00Z");

  // After the reply, 2 new unanswered texts can pause and flag that line again.
  recordOpener(state, FRIEND, "2026-12-27T00:03:00Z", LINE_A);
  recordOpener(state, FRIEND, "2026-12-27T00:04:00Z", LINE_A);
  assert.deepEqual(friendsNeedingFlag(state), [{ friend: FRIEND, lineId: LINE_A }]);
});

test("reply to another line does not clear the paused line's count", () => {
  const state = {};
  recordOpener(state, FRIEND, "2026-12-27T00:00:00Z", LINE_A);
  recordOpener(state, FRIEND, "2026-12-27T00:01:00Z", LINE_A);
  markFlagged(state, FRIEND, LINE_A);
  recordInbound(state, FRIEND, "2026-12-27T00:02:00Z", LINE_B);
  assert.equal(isQuiet(state, FRIEND, LINE_A), true);
  assert.equal(isQuiet(state, FRIEND, LINE_B), false);
  // LINE_A stays paused (and already flagged for this pause).
  assert.deepEqual(friendsNeedingFlag(state), []);
  recordInbound(state, FRIEND, "2026-12-27T00:03:00Z", LINE_A);
  assert.equal(isQuiet(state, FRIEND, LINE_A), false);
});

test("legacy friend-wide quiet state is dropped instead of pausing a line", () => {
  const state = { quiet: { [FRIEND]: { sentSinceReply: 2, lastInboundAt: null, flagged: false } } };
  assert.equal(isQuiet(state, FRIEND, LINE_A), false);
  assert.equal(isQuiet(state, FRIEND, LINE_B), false);
  assert.deepEqual(friendsNeedingFlag(state), []);
});

test("intro goes first to a friend, never to Lukas", () => {
  const introduced = {};
  assert.deepEqual(planOpener({ linePhone: "+1916", friend: FRIEND, lukas: LUKAS, introduced }), { action: "intro", text: INTRO_TEXT });
  markIntroduced(introduced, "+1916", FRIEND);
  assert.equal(planOpener({ linePhone: "+1916", friend: FRIEND, lukas: LUKAS, introduced }).action, "model");
  assert.equal(planOpener({ linePhone: "+1951", friend: FRIEND, lukas: LUKAS, introduced }).action, "intro");
  assert.equal(planOpener({ linePhone: "+1916", friend: LUKAS, lukas: LUKAS, introduced: {} }).action, "model");
});

test("topics rotate weather/news/fact; weather once per target per day", () => {
  assert.deepEqual(TOPIC_KINDS, ["weather", "news", "fact"]);
  assert.notEqual(chooseTopicKind({ lastKind: "news" }), "news");
  assert.equal(chooseTopicKind({ lastKind: "weather" }), "news");
  assert.equal(chooseTopicKind({ lastKind: "fact" }), "weather");
  const kind = chooseTopicKind({ lastKind: "fact", targetKey: "f", day: "d", weatherUsed: { f: "d" } });
  assert.equal(kind, "news");
  assert.equal(
    chooseTopicKind({ lastKind: "fact", targetKey: "f", day: "d", weatherUsed: { f: "d" }, newsAvailable: false }),
    "fact"
  );
  // Forced topic (test sends) ignores rotation, weather/day use and news availability.
  assert.equal(chooseTopicKind({ lastKind: "news", forcedKind: "news" }), "news");
  assert.equal(
    chooseTopicKind({ lastKind: "weather", targetKey: "f", day: "d", weatherUsed: { f: "d" }, forcedKind: "weather" }),
    "weather"
  );
  assert.equal(chooseTopicKind({ lastKind: "fact", newsAvailable: false, forcedKind: "news" }), "news");
  assert.equal(chooseTopicKind({ forcedKind: "bogus" }), null);
  // Old state may say the last opener was a kind no longer in the rotation.
  assert.ok(TOPIC_KINDS.includes(chooseTopicKind({ lastKind: "something" })));
});

test("RSS parsing keeps description, source and link; friendly filter rejects junk", () => {
  const xml = "<rss><item><title>Keith Allen Peterson obituary - Funeral Home</title><description>Remembering Keith</description><pubDate>Sat, 26 Dec 2026 10:00:00 GMT</pubDate></item><item><title>Police Logs for June 10-11 | Crime - nrtoday.com</title><pubDate>Sat, 26 Dec 2026 10:00:00 GMT</pubDate></item><item><title>DINT arrests two after Roseburg drug probe - KMTR</title><pubDate>Sat, 26 Dec 2026 10:00:00 GMT</pubDate></item><item><title>Now hiring: line cooks wanted downtown - News Review</title><pubDate>Sat, 26 Dec 2026 10:00:00 GMT</pubDate></item><item><title>Clackamas Varsity Football @ Roseburg - MaxPreps</title><pubDate>Sat, 26 Dec 2026 10:00:00 GMT</pubDate></item><item><title>Roseburg High School (OR) Basketball - MaxPreps</title><source>MaxPreps</source><pubDate>Sat, 26 Dec 2026 10:00:00 GMT</pubDate></item><item><title>New footbridge opens over the river downtown - News Review</title><link>https://example.com/bridge</link><description><![CDATA[<p>The new footbridge opens Saturday at 10 a.m. with a ribbon cutting.</p>]]></description><source url=\"https://example.com\">News Review</source><pubDate>Sat, 26 Dec 2026 10:00:00 GMT</pubDate></item></rss>";
  const items = parseRssItems(xml);
  assert.equal(parseRssHeadlines(xml).length, 7);
  assert.equal(items[0].description, "Remembering Keith");
  assert.equal(items[6].title, "New footbridge opens over the river downtown");
  assert.equal(items[6].link, "https://example.com/bridge");
  assert.match(items[6].description, /opens Saturday at 10 a\.m\./);
  assert.equal(items[6].source, "News Review");

  assert.equal(isFitHeadline("Keith Allen Peterson obituary - Funeral Home"), false);
  assert.equal(isFitHeadline("Police Logs for June 10-11 | Crime"), false);
  assert.equal(isFitHeadline("DINT arrests two after Roseburg drug probe"), false);
  assert.equal(isFitHeadline("Now hiring: line cooks wanted downtown"), false);
  assert.equal(isFitHeadline("Clackamas Varsity Football @ Roseburg - MaxPreps"), false);
  assert.equal(isFitHeadline("Schedule - Umpqua Valley Christian Monarchs (Roseburg, OR) Basketball 26-27 - MaxPreps"), false);
  assert.equal(isFitHeadline("Downtown Roseburg Dec 26.jpg - nrtoday.com"), false);
  assert.equal(isFitHeadline("Missing Roseburg teen found safe"), false);
  assert.equal(isFitHeadline("Roseburg house fire displaces family"), false);
  assert.equal(isFriendlyNews({ title: "Roseburg High School (OR) Basketball", source: "MaxPreps" }), false);
  assert.equal(isFitHeadline("New footbridge opens over the river downtown"), true);
  assert.equal(isFitHeadline("New Roseburg restaurant opens downtown"), true);
  assert.equal(isFitHeadline("Roseburg football beats Grants Pass in league opener"), true);
  assert.equal(isFitHeadline("Up to 25-Foot Waves Coming to Oregon Coast"), true);
  assert.equal(isFitHeadline("Newport's Seafood and Wine Fest celebrates 50 years"), true);
});

test("news picks fresh friendly unused headlines and never reuses them", () => {
  const xml = "<rss><item><title>Keith Allen Peterson obituary - Funeral Home</title></item><item><title>Clackamas Varsity Football @ Roseburg - MaxPreps</title></item><item><title>New footbridge opens over the river downtown - News Review</title><pubDate>Sat, 26 Dec 2026 10:00:00 GMT</pubDate></item><item><title>Old story about the county fair - KPIC</title><pubDate>Fri, 25 Dec 2026 10:00:00 GMT</pubDate></item><item><title>Old story about the county fair - KPIC</title><pubDate>Fri, 25 Dec 2026 10:00:00 GMT</pubDate></item></rss>";
  assert.equal(pickNewsHeadline(xml, [], NOW), "New footbridge opens over the river downtown");
  assert.equal(pickNewsHeadline(xml, ["New footbridge opens over the river downtown"], NOW), "Old story about the county fair");
  assert.equal(pickNewsHeadline(xml, ["New footbridge opens over the river downtown", "Old story about the county fair"], NOW), null);
});

test("article summary comes from meta tags / JSON-LD / paragraphs", () => {
  const metaHtml = '<html><head><meta content="The new footbridge opens Saturday at 10 a.m. in downtown Roseburg with a ribbon cutting." property="og:description"><title>Story</title></head><body><p>Body text here that is long enough to be a paragraph fallback for the article.</p></body></html>';
  assert.match(extractArticleSummary(metaHtml), /footbridge opens Saturday/);

  const ldHtml = '<script type="application/ld+json">{"@type":"NewsArticle","description":"A whale watch week runs Dec 27 through 31 along the Oregon coast."}</script>';
  assert.match(extractArticleSummary(ldHtml), /whale watch week/);

  const pHtml = "<html><body><p>Roseburg hosts its annual tree lighting on Friday evening downtown with music and hot cocoa for families.</p></body></html>";
  assert.match(extractArticleSummary(pHtml), /annual tree lighting/);
});

test("Google News links resolve to publisher URLs", async () => {
  const fetchImpl = async (url, opts = {}) => {
    if (String(url).includes("news.google.com/rss/articles/")) {
      return new Response('<div data-n-a-sg="sig123" data-n-a-ts="1700000000"></div>', { status: 200 });
    }
    if (String(url).includes("DotsSplashUi")) {
      assert.match(String(opts.body), /Fbv4je/);
      return new Response(')]}\'\n\n[["wrb.fr","Fbv4je","[\\"garturlres\\",\\"https://news.example.com/bridge\\",1]",null]]', { status: 200 });
    }
    throw new Error("unexpected url");
  };
  const url = await resolveGoogleNewsUrl("https://news.google.com/rss/articles/ABC123?oc=5", { fetchImpl });
  assert.equal(url, "https://news.example.com/bridge");
});

test("news picker fetches article summary and falls back to RSS description", async () => {
  const xml = '<rss><item><title>New footbridge opens over the river downtown - News Review</title><link>https://news.example.com/bridge</link><description><![CDATA[Short RSS blurb about the footbridge.]]></description><source>News Review</source><pubDate>Sat, 26 Dec 2026 10:00:00 GMT</pubDate></item></rss>';
  let called = 0;
  const fetchImpl = async (url) => {
    called += 1;
    assert.equal(String(url), "https://news.example.com/bridge");
    return new Response('<html><head><meta name="description" content="The footbridge opens Saturday at 10 a.m. at Fir Grove Park with a ribbon cutting."></head></html>', { status: 200 });
  };
  const story = await pickNewsStory(xml, [], { nowMs: NOW, fetchImpl });
  assert.equal(called, 1);
  assert.equal(story.title, "New footbridge opens over the river downtown");
  assert.equal(story.url, "https://news.example.com/bridge");
  assert.match(story.summary, /Fir Grove Park/);

  const failedFetch = async () => new Response("blocked", { status: 403 });
  const fallback = await pickNewsStory(xml, [], { nowMs: NOW, fetchImpl: failedFetch });
  assert.match(fallback.summary, /Short RSS blurb/);

  const headlineOnlyXml = '<rss><item><title>New footbridge opens over the river downtown - News Review</title><link>https://news.example.com/bridge</link><pubDate>Sat, 26 Dec 2026 10:00:00 GMT</pubDate></item></rss>';
  assert.equal(await pickNewsStory(headlineOnlyXml, [], { nowMs: NOW, fetchImpl: failedFetch }), null);
});

test("opener context is remembered per thread and passed into follow-up replies", () => {
  let contexts = {};
  contexts = rememberThreadContext(contexts, "+1916|" + FRIEND, {
    at: new Date(NOW).toISOString(),
    kind: "news",
    text: "did you see theyre opening a footbridge downtown?",
    context: 'Headline: "New footbridge opens over the river downtown"\nSummary: opens Saturday at 10 a.m. at Fir Grove Park.',
  });
  const recent = recentThreadContext(contexts, "+1916|" + FRIEND, { nowMs: NOW + 1000 });
  assert.equal(recent.length, 1);
  assert.match(recent[0].context, /Fir Grove Park/);
  assert.equal(recentThreadContext(contexts, "+1916|" + LUKAS, { nowMs: NOW + 1000 }).length, 0);
  assert.equal(recentThreadContext(contexts, "+1916|" + FRIEND, { nowMs: NOW + 20 * 24 * 60 * 60_000 }).length, 0);

  const messages = buildMessages({
    name: "Mike",
    thread: [
      { direction: "out", body: "did you see theyre opening a footbridge downtown?" },
      { direction: "in", body: "wdym, where at?" },
    ],
    mode: "reply",
    openerContext: recent,
  });
  assert.equal(messages.length, 3);
  assert.match(messages[0].content, /Fir Grove Park/);
  assert.match(messages[0].content, /don't invent details/);
  assert.equal(messages[2].content, "wdym, where at?");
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
