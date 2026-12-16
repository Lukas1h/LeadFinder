// Tests for the pure automation runtime helpers: guard decision logic and
// window clamping/scheduling. No DB, no sends. Run: npx tsx scripts/automation-runtime.test.mts
import assert from "node:assert/strict";
import {
  dedupeKeyFor,
  effectiveQuietDays,
  evaluateSendGuards,
  nextLiveSendAt,
  nextWindowStart,
  scheduleForSend,
  scheduleForWait,
  scheduleLiveBatch,
  type GuardInput,
} from "../src/lib/automations/guards";

let passed = 0;
const t = (name: string, fn: () => void) => {
  fn();
  passed++;
  console.log(`ok - ${name}`);
};

const line = {
  pausedReason: null as string | null,
  sendDays: [1, 2, 3, 4, 5],
  sendStartMinute: 9 * 60,
  sendEndMinute: 17 * 60,
  timeZone: "America/Los_Angeles",
};
// Wed Dec 16 2026, 10:00 PST (18:00 UTC).
const inside = new Date("2026-12-16T18:00:00.000Z");
// Wed Dec 16 2026, 08:00 PST (16:00 UTC) — before the 9am window.
const beforeOpen = new Date("2026-12-16T16:00:00.000Z");

const baseGuard: GuardInput = {
  now: inside,
  automationMode: "live",
  runMode: "live",
  runStatus: "scheduled",
  agentStatus: "cold",
  line,
  handle: "+15415551234",
  inboundSinceRun: false,
  otherOutboundSinceRun: false,
  otherOutboundLast3Days: false,
};

t("clean live run passes every guard", () => {
  assert.deepEqual(evaluateSendGuards(baseGuard), { ok: true });
});

t("approve mode needs an approved (scheduled) run", () => {
  assert.deepEqual(
    evaluateSendGuards({ ...baseGuard, automationMode: "approve", runMode: "approve" }),
    { ok: true }
  );
  const waiting = evaluateSendGuards({
    ...baseGuard,
    automationMode: "approve",
    runMode: "approve",
    runStatus: "awaiting_approval",
  });
  assert.equal(waiting.ok, false);
  if (!waiting.ok) assert.match(waiting.reason, /approved/i);
});

t("off/shadow automation and shadow runs cannot send", () => {
  for (const mode of ["off", "shadow"]) {
    const res = evaluateSendGuards({ ...baseGuard, automationMode: mode });
    assert.equal(res.ok, false);
  }
  const shadowRun = evaluateSendGuards({
    ...baseGuard,
    automationMode: "approve",
    runMode: "shadow",
  });
  assert.equal(shadowRun.ok, false);
});

t("declined or ignored agent is do-not-contact", () => {
  for (const status of ["declined", "ignored"]) {
    const res = evaluateSendGuards({ ...baseGuard, agentStatus: status });
    assert.equal(res.ok, false);
    if (!res.ok) assert.match(res.reason, /do-not-contact/i);
  }
});

t("inbound or other outbound cancels the send", () => {
  for (const patch of [
    { inboundSinceRun: true },
    { otherOutboundSinceRun: true },
    { otherOutboundLast3Days: true },
  ]) {
    const res = evaluateSendGuards({ ...baseGuard, ...patch });
    assert.equal(res.ok, false);
  }
});

t("Lukas's own numbers are never texted", () => {
  const res = evaluateSendGuards({ ...baseGuard, handle: "+15414303372" });
  assert.equal(res.ok, false);
  if (!res.ok) assert.match(res.reason, /Lukas/i);
});

t("missing or paused line fails; outside window returns retryAt", () => {
  const gone = evaluateSendGuards({ ...baseGuard, line: null });
  assert.equal(gone.ok, false);
  if (!gone.ok) assert.equal(gone.retryAt, undefined);

  const paused = evaluateSendGuards({ ...baseGuard, line: { ...line, pausedReason: "paused" } });
  assert.equal(paused.ok, false);
  if (!paused.ok) assert.match(paused.reason, /paused/i);

  const outside = evaluateSendGuards({ ...baseGuard, now: beforeOpen });
  assert.equal(outside.ok, false);
  if (!outside.ok) {
    assert.equal(outside.retryAt?.toISOString(), "2026-12-16T17:00:00.000Z");
  }

  const noDays = evaluateSendGuards({
    ...baseGuard,
    line: { ...line, sendDays: [] },
  });
  assert.equal(noDays.ok, false);
  if (!noDays.ok) assert.equal(noDays.retryAt, undefined);
});

t("nextWindowStart returns now inside, next open outside, null with no days", () => {
  assert.equal(nextWindowStart(inside, line)?.getTime(), inside.getTime());
  assert.equal(nextWindowStart(beforeOpen, line)?.toISOString(), "2026-12-16T17:00:00.000Z");
  assert.equal(nextWindowStart(beforeOpen, { ...line, sendDays: [] }), null);
});

t("scheduleForWait clamps into the window (inside, before open, past close)", () => {
  // Inside the window: unchanged except the wait.
  assert.equal(
    scheduleForWait(inside, 30 * 60_000, line).toISOString(),
    "2026-12-16T18:30:00.000Z"
  );
  // 8:00 + 30m still before 9:00 -> 9:00 PST (17:00 UTC).
  assert.equal(
    scheduleForWait(beforeOpen, 30 * 60_000, line).toISOString(),
    "2026-12-16T17:00:00.000Z"
  );
  // Wed 16:45 PST + 30m = 17:15 -> Thu 9:00 PST (17:00 UTC).
  assert.equal(
    scheduleForWait(new Date("2026-12-17T00:45:00.000Z"), 30 * 60_000, line).toISOString(),
    "2026-12-17T17:00:00.000Z"
  );
});

t("scheduleForSend is now + 1-4 min clamped into the window", () => {
  assert.equal(scheduleForSend(beforeOpen, line, () => 0).toISOString(), "2026-12-16T17:00:00.000Z");
  assert.equal(
    scheduleForSend(inside, line, () => 0).toISOString(),
    "2026-12-16T18:01:00.000Z"
  );
  assert.equal(
    scheduleForSend(inside, line, () => 0.999999).toISOString(),
    "2026-12-16T18:04:00.000Z"
  );
});

const gapLine = {
  ...line,
  minGapSeconds: 60,
  maxGapSeconds: 300,
};

t("live batch staggers by the line's min/max gap and clamps at close", () => {
  const batch = scheduleLiveBatch(beforeOpen, gapLine, 3, () => 0);
  assert.deepEqual(
    batch.map((d) => d.toISOString()),
    ["2026-12-16T17:00:00.000Z", "2026-12-16T17:01:00.000Z", "2026-12-16T17:02:00.000Z"]
  );
  const next = nextLiveSendAt(inside, gapLine, new Date("2026-12-16T18:00:00.000Z"), () => 0.5);
  // 10:00 + 180s = 10:03 PST.
  assert.equal(next.toISOString(), "2026-12-16T18:03:00.000Z");
});

t("dedupeKeyFor and effectiveQuietDays", () => {
  assert.equal(dedupeKeyFor({ agentId: "a1", dedupeKey: "listing:l1:sold" }, "item", "live"), "listing:l1:sold");
  assert.equal(dedupeKeyFor({ agentId: "a1", dedupeKey: "listing:l1:sold" }, "agent", "approve"), "agent:a1");
  assert.equal(
    dedupeKeyFor({ agentId: "a1", dedupeKey: "listing:l1:sold" }, "item", "shadow"),
    "shadow:listing:l1:sold"
  );
  assert.equal(effectiveQuietDays(1), 3);
  assert.equal(effectiveQuietDays(21), 21);
});

console.log(`${passed} tests passed`);
