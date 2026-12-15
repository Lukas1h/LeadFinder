// Tests for src/lib/smsSync.ts (pure matching logic). Run: npx tsx scripts/sms-sync.test.mts
import assert from "node:assert/strict";
import { matchPhoneMessages, normalizeMessageText, type LfMsg, type PhoneMsg } from "../src/lib/smsSync";

let passed = 0;
const t = (name: string, fn: () => void) => {
  fn();
  passed++;
  console.log(`ok - ${name}`);
};

const t0 = new Date("2026-12-14T10:00:00.000Z");
const at = (minutesFromT0: number) => new Date(t0.getTime() + minutesFromT0 * 60_000);
const hours = (h: number) => h * 60;

function phone(overrides: Partial<PhoneMsg> = {}): PhoneMsg {
  return {
    guid: "p1",
    handle: "+19165551234",
    direction: "in",
    text: "Hello there",
    at: t0,
    error: 0,
    hasAttachments: false,
    ...overrides,
  };
}

function lf(overrides: Partial<LfMsg> = {}): LfMsg {
  return {
    guid: "l1",
    handle: "+19165551234",
    direction: "in",
    body: "Hello there",
    sentAt: t0,
    hasAttachments: false,
    error: 0,
    ...overrides,
  };
}

t("normalizeMessageText: NFKC, straight quotes, whitespace, lowercase", () => {
  assert.equal(normalizeMessageText("  Hello   “World”\n"), 'hello "world"');
  assert.equal(normalizeMessageText("It’s  ＦＩＮＥ"), "it's fine");
  assert.equal(normalizeMessageText(null), "");
  const result = matchPhoneMessages(
    [phone({ text: "  Hello   “World”\n" })],
    [lf({ body: 'hello "world"' })],
  );
  assert.equal(result.matched, 1);
  assert.equal(result.missing.length, 0);
});

t("requires same normalized handle and direction", () => {
  const phoneRows = [
    phone({ guid: "p-email", handle: "Jane@Example.com", text: "hi" }),
    phone({ guid: "p-dir", direction: "out", text: "hi" }),
  ];
  const lfRows = [
    lf({ guid: "l-email", handle: "jane@example.com", body: "hi" }),
    lf({ guid: "l-dir", direction: "in", body: "hi" }),
  ];
  const result = matchPhoneMessages(phoneRows, lfRows);
  // The email ones match each other; p-dir has only an inbound LF row so it stays missing.
  assert.equal(result.matched, 1);
  assert.deepEqual(result.missing.map((m) => m.guid), ["p-dir"]);
});

t("exact text match within 6 h; outside 6 h is missing", () => {
  assert.equal(matchPhoneMessages([phone()], [lf({ sentAt: at(hours(6)) })]).matched, 1);
  const late = matchPhoneMessages([phone()], [lf({ sentAt: new Date(at(hours(6)).getTime() + 1) })]);
  assert.equal(late.matched, 0);
  assert.equal(late.missing.length, 1);
});

t("prefix match only when the shorter text is at least 20 chars", () => {
  const prefix20 = "12345678901234567890";
  const ok = matchPhoneMessages(
    [phone({ text: `${prefix20} and more` })],
    [lf({ body: prefix20 })],
  );
  assert.equal(ok.matched, 1);

  const prefix19 = "1234567890123456789";
  const tooShort = matchPhoneMessages(
    [phone({ text: `${prefix19} and more` })],
    [lf({ body: prefix19 })],
  );
  assert.equal(tooShort.matched, 0);

  const divergent = "12345678901234567890 different";
  const no = matchPhoneMessages(
    [phone({ text: `${prefix20} one thing` })],
    [lf({ body: divergent })],
  );
  assert.equal(no.matched, 0);
});

t("empty/null phone text matches empty body or attachment within ±10 min", () => {
  const window = 10;
  assert.equal(
    matchPhoneMessages([phone({ text: null })], [lf({ body: null, sentAt: at(window) })]).matched,
    1,
  );
  assert.equal(
    matchPhoneMessages([phone({ text: "   " })], [lf({ body: "  ", sentAt: at(-window) })]).matched,
    1,
  );
  assert.equal(
    matchPhoneMessages(
      [phone({ text: null })],
      [lf({ body: "a caption", hasAttachments: true, sentAt: at(5) })],
    ).matched,
    1,
  );
  // LF row with body and no attachment doesn't match an empty phone text.
  assert.equal(
    matchPhoneMessages([phone({ text: null })], [lf({ body: "something" })]).matched,
    0,
  );
  // Outside ±10 min no match.
  assert.equal(
    matchPhoneMessages(
      [phone({ text: null })],
      [lf({ body: null, sentAt: new Date(at(window).getTime() + 1) })],
    ).matched,
    0,
  );
});

t("greedy oldest-first picks the smallest |Δt| and each LF row at most once", () => {
  // P1 at t0 (oldest) can use LF_old (-5 h) or LF_near (+10 min); it must take
  // LF_near (smallest Δt), leaving P2 at +1h1ms unable to use either: LF_old is
  // just outside 6 h for P2 and LF_near is already used.
  const phoneRows = [
    phone({ guid: "p1", at: t0 }),
    phone({ guid: "p2", at: new Date(at(hours(1)).getTime() + 1) }),
  ];
  const lfRows = [
    lf({ guid: "lf-old", sentAt: at(-hours(5)) }),
    lf({ guid: "lf-near", sentAt: at(10) }),
  ];
  const result = matchPhoneMessages(phoneRows, lfRows);
  // Wait: P2 actually matches lf-near only if it weren't used; it stays missing.
  assert.equal(result.matched, 1);
  assert.deepEqual(result.missing.map((m) => m.guid), ["p2"]);

  // Two phone rows, one LF row: only one matches.
  const once = matchPhoneMessages(
    [phone({ guid: "p1" }), phone({ guid: "p2" })],
    [lf({ guid: "only" })],
  );
  assert.equal(once.matched, 1);
  assert.equal(once.missing.length, 1);
});

t("failedDelivery: outbound phone messages with error !== 0, matched or not", () => {
  const phoneRows = [
    phone({ guid: "out-failed-matched", direction: "out", text: "Hi", error: 22 }),
    phone({ guid: "out-failed-missing", direction: "out", text: "Never stored", error: 22 }),
    phone({ guid: "out-ok", direction: "out", text: "Fine", error: 0, at: at(1) }),
    phone({ guid: "in-failed", direction: "in", text: "Huh", error: 5, at: at(2) }),
  ];
  const lfRows = [
    lf({ guid: "l-out", direction: "out", body: "Hi" }),
    lf({ guid: "l-ok", direction: "out", body: "Fine", sentAt: at(1) }),
    lf({ guid: "l-in", direction: "in", body: "Huh", sentAt: at(2) }),
  ];
  const result = matchPhoneMessages(phoneRows, lfRows);
  assert.equal(result.matched, 3);
  assert.deepEqual(result.missing.map((m) => m.guid), ["out-failed-missing"]);
  assert.deepEqual(
    result.failedDelivery.map((m) => m.guid),
    ["out-failed-matched", "out-failed-missing"],
  );
});

console.log(`${passed} passed`);
