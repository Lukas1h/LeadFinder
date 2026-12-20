// Tests for src/lib/autoOutreach/pacing.ts (pure cold-outreach pacing). No DB.
// Run: npx tsx src/lib/autoOutreach/pacing.test.mts
import assert from "node:assert/strict";
import {
  coldGapMs,
  coldSendDue,
  effectiveCap,
  firstSendOffsetMinutes,
  type PacingLine,
} from "./pacing";

let passed = 0;
const t = (name: string, fn: () => void) => {
  fn();
  passed++;
  console.log(`ok - ${name}`);
};

function line(overrides: Partial<PacingLine> = {}): PacingLine {
  return {
    autoSend: true,
    pausedReason: null,
    dailyCap: 40,
    rampStartedAt: null,
    sendDays: [0, 1, 2, 3, 4, 5, 6],
    sendStartMinute: 540,
    sendEndMinute: 1020,
    breakStartMinute: null,
    breakEndMinute: null,
    timeZone: "UTC",
    minGapSeconds: 0,
    maxGapSeconds: 300,
    nextSendAt: null,
    heldUntil: null,
    ...overrides,
  };
}

t("effectiveCap tiers at days 0, 7, 14, 21, 28 (dailyCap 40)", () => {
  const start = new Date("2026-12-01T00:00:00.000Z");
  const atDay = (days: number) => new Date(start.getTime() + days * 86_400_000);
  const l = line({ rampStartedAt: start, dailyCap: 40 });
  assert.equal(effectiveCap(l, atDay(0)), 5);
  assert.equal(effectiveCap(l, atDay(7)), 10);
  assert.equal(effectiveCap(l, atDay(14)), 20);
  assert.equal(effectiveCap(l, atDay(21)), 30);
  assert.equal(effectiveCap(l, atDay(28)), 40);
});

t("effectiveCap never exceeds dailyCap (day 21 with cap 25 → 25)", () => {
  const start = new Date("2026-12-01T00:00:00.000Z");
  const now = new Date(start.getTime() + 21 * 86_400_000);
  const l = line({ rampStartedAt: start, dailyCap: 25 });
  assert.equal(effectiveCap(l, now), 25);
});

t("coldGapMs spreads 5/day over the open window (rand 0 → 0.5 × 84 min)", () => {
  const now = new Date("2026-12-21T20:00:00.000Z");
  const l = line({
    rampStartedAt: new Date(now.getTime() - 86_400_000),
    dailyCap: 40,
    sendStartMinute: 540,
    sendEndMinute: 1020,
    breakStartMinute: 780,
    breakEndMinute: 840,
  });
  // Open window = 480 − 60 = 420 min; 420 / 5 = 84 min per send.
  assert.equal(coldGapMs(l, now, () => 0), 42 * 60_000);
});

t("coldGapMs at rand 0.999 is about 1.1 × 84 min at 5/day", () => {
  const now = new Date("2026-12-21T20:00:00.000Z");
  const l = line({
    rampStartedAt: new Date(now.getTime() - 86_400_000),
    dailyCap: 40,
    sendStartMinute: 540,
    sendEndMinute: 1020,
    breakStartMinute: 780,
    breakEndMinute: 840,
  });
  const expected = 84 * 60_000 * (0.5 + 0.6 * 0.999);
  const actual = coldGapMs(l, now, () => 0.999);
  assert.ok(Math.abs(actual - expected) < 1);
});

t("coldGapMs falls back to the min/max gap at 40/day", () => {
  const now = new Date("2026-12-21T20:00:00.000Z");
  const l = line({
    dailyCap: 40,
    sendStartMinute: 540,
    sendEndMinute: 900,
    breakStartMinute: 780,
    breakEndMinute: 840,
    minGapSeconds: 300,
    maxGapSeconds: 660,
  });
  // Open window = 360 − 60 = 300 min; 300 / 40 = 7.5 min × 1.0994 ≈ 8.25 min < 11 min max.
  const expectedBase = Math.round((300 + 0.999 * (660 - 300)) * 1000);
  assert.equal(coldGapMs(l, now, () => 0.999), expectedBase);
});

t("firstSendOffsetMinutes is deterministic and in 0..44", () => {
  for (const lineKey of ["line-a", "line-b", "916", "951"]) {
    for (const dateKey of ["2026-12-21", "2026-12-22", "2027-01-01"]) {
      const first = firstSendOffsetMinutes(lineKey, dateKey);
      const second = firstSendOffsetMinutes(lineKey, dateKey);
      assert.equal(first, second);
      assert.ok(Number.isInteger(first));
      assert.ok(first >= 0 && first <= 44);
    }
  }
});

t("coldSendDue holds the first send of the day for the offset", () => {
  const now = new Date("2026-12-21T09:00:00.000Z");
  let lineKey = "line-1";
  while (firstSendOffsetMinutes(lineKey, "2026-12-21") === 0) lineKey += "-x";
  const offset = firstSendOffsetMinutes(lineKey, "2026-12-21");
  const l = line({ sendStartMinute: 540, sendEndMinute: 1020 });

  const first = coldSendDue(l, 0, now, lineKey);
  assert.equal(first.due, false);
  assert.equal(first.reason, "waiting_gap");
  assert.equal(
    first.nextAt?.getTime(),
    new Date(Date.UTC(2026, 11, 21, 9, offset, 0)).getTime()
  );

  // Once one text has gone out today the jitter no longer holds it.
  const later = coldSendDue(l, 1, now, lineKey);
  assert.equal(later.due, true);
  assert.equal(later.reason, "due");

  // Without a lineKey the old behaviour is unchanged.
  const noKey = coldSendDue(l, 0, now);
  assert.equal(noKey.due, true);
  assert.equal(noKey.reason, "due");
});

console.log(`${passed} passed`);
