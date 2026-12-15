// Tests for src/lib/autoOutreach/health.ts (pure early-stop logic). No DB.
// Run: npx tsx src/lib/autoOutreach/health.test.mts
import assert from "node:assert/strict";
import {
  evaluateHealth,
  isBadDay,
  poissonCdf,
  replyLatencyCdf,
  type DaySend,
} from "./health";

let passed = 0;
const t = (name: string, fn: () => void) => {
  fn();
  passed++;
  console.log(`ok - ${name}`);
};

const now = new Date("2026-12-15T20:00:00.000Z");
const minutesAgo = (minutes: number) => new Date(now.getTime() - minutes * 60_000);

function sends(
  count: number,
  minutesSinceSend: number,
  replied = 0,
  declined = 0,
): DaySend[] {
  return Array.from({ length: count }, (_, i) => {
    const sentAt = minutesAgo(minutesSinceSend);
    const respondedAt =
      i < replied + declined ? new Date(sentAt.getTime() + 5 * 60_000) : null;
    return { sentAt, respondedAt, declined: i >= replied && i < replied + declined };
  });
}

t("replyLatencyCdf endpoints and interpolation", () => {
  assert.equal(replyLatencyCdf(0), 0);
  assert.equal(replyLatencyCdf(-5), 0);
  assert.equal(replyLatencyCdf(2.8), 0.25);
  assert.equal(replyLatencyCdf(9.5), 0.5);
  assert.equal(replyLatencyCdf(43), 0.75);
  assert.equal(replyLatencyCdf(180), 0.9);
  assert.equal(replyLatencyCdf(720), 1);
  assert.equal(replyLatencyCdf(5000), 1);
  // Halfway between 0 and 2.8 minutes → halfway between 0 and 0.25.
  assert.ok(Math.abs(replyLatencyCdf(1.4) - 0.125) < 1e-9);
});

t("poissonCdf basic values", () => {
  assert.equal(poissonCdf(-1, 2), 0);
  assert.equal(poissonCdf(0, 0), 1);
  assert.ok(Math.abs(poissonCdf(0, 2) - Math.exp(-2)) < 1e-12);
  const sum = poissonCdf(3, 2);
  const expected = Math.exp(-2) * (1 + 2 + 2 + 8 / 6);
  assert.ok(Math.abs(sum - expected) < 1e-12);
  assert.ok(poissonCdf(50, 2) > 0.999999);
});

t("normal day: no hold", () => {
  const result = evaluateHealth({
    today: sends(25, 180, 4),
    baselineRate: 0.15,
    probe: false,
    now,
  });
  assert.equal(result.hold, false);
  assert.equal(result.kind, null);
  assert.equal(result.reason, null);
  assert.equal(result.observed, 4);
  assert.ok(result.expected > 3);
});

t("0 from 25 holds on a normal day", () => {
  const result = evaluateHealth({
    today: sends(25, 180, 0),
    baselineRate: 0.15,
    probe: false,
    now,
  });
  assert.equal(result.hold, true);
  assert.equal(result.kind, "low_replies");
  assert.equal(result.observed, 0);
  assert.equal(result.reason, "0 replies from 25 texts today (about 3 expected)");
  assert.ok(result.pValue != null && result.pValue < 0.05);
});

t("probe day is stricter than a normal day (α = 0.15 vs 0.05)", () => {
  // 20 old sends × 0.2 baseline = 4 expected; 1 reply → p ≈ 0.0916.
  const today = sends(20, 800, 1);
  const normal = evaluateHealth({ today, baselineRate: 0.2, probe: false, now });
  const probe = evaluateHealth({ today, baselineRate: 0.2, probe: true, now });
  assert.equal(normal.hold, false);
  assert.equal(probe.hold, true);
  assert.equal(probe.kind, "low_replies");
  assert.ok(probe.pValue != null && probe.pValue > 0.05 && probe.pValue < 0.15);
});

t("too little evidence: expected under 2.0 never holds, even on a probe day", () => {
  // 19 sends × 0.1 = 1.9 expected, 0 replies → p ≈ 0.1496 < 0.15 but expected < 2.
  const result = evaluateHealth({
    today: sends(19, 800, 0),
    baselineRate: 0.1,
    probe: true,
    now,
  });
  assert.equal(result.expected < 2, true);
  assert.equal(result.hold, false);
});

t("declines trigger holds", () => {
  const result = evaluateHealth({
    today: sends(25, 60, 0, 5),
    baselineRate: 0.15,
    probe: false,
    now,
  });
  assert.equal(result.hold, true);
  assert.equal(result.kind, "declines");
  assert.equal(result.reason, "5 of 25 texts today were declined");
});

t("declines below threshold do not trigger", () => {
  const result = evaluateHealth({
    today: sends(25, 60, 0, 4),
    baselineRate: 0.15,
    probe: false,
    now,
  });
  assert.equal(result.hold, false);
});

t("isBadDay: ≥20 sends and rate under half baseline", () => {
  assert.equal(isBadDay(sends(19, 180, 0), 0.15, now), false);
  assert.equal(isBadDay(sends(20, 180, 1), 0.15, now), true); // 5% < 7.5%
  assert.equal(isBadDay(sends(20, 180, 2), 0.15, now), false); // 10% ≥ 7.5%
  // Replies after asOf don't count yet.
  const lateReply: DaySend[] = sends(20, 180, 0);
  lateReply[0].respondedAt = new Date(now.getTime() + 60_000);
  assert.equal(isBadDay(lateReply, 0.15, now), true);
});

console.log(`${passed} passed`);
