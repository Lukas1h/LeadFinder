import test from "node:test";
import assert from "node:assert/strict";

import { appleDateToIso, APPLE_EPOCH_ISO, APPLE_EPOCH_MS } from "../lib/dates.mjs";
import { maskHandle, sanitizeMessage } from "../lib/log.mjs";

test("Apple epoch is 2001-01-01T00:00:00.000Z", () => {
  assert.equal(APPLE_EPOCH_ISO, "2001-01-01T00:00:00.000Z");
  assert.equal(APPLE_EPOCH_MS, Date.UTC(2001, 0, 1));
});

test("null/zero/negative dates become null", () => {
  assert.equal(appleDateToIso(null), null);
  assert.equal(appleDateToIso(0), null);
  assert.equal(appleDateToIso(-5), null);
  assert.equal(appleDateToIso("not a date"), null);
});

test("seconds-since-2001 values are read as seconds", () => {
  assert.equal(appleDateToIso(2000), "2001-01-01T00:33:20.000Z");
  assert.equal(appleDateToIso("800000000").startsWith("2026-"), true);
});

test("values above 1e12 are read as nanoseconds", () => {
  // 2e12 ns == 2000 s since the Apple epoch.
  assert.equal(appleDateToIso(2_000_000_000_000), "2001-01-01T00:33:20.000Z");
  // A realistic modern value (nanoseconds) lands in this decade.
  assert.equal(appleDateToIso(800_000_000_000_000_000).startsWith("2026-"), true);
});

test("phone handles are masked to their last four digits", () => {
  assert.equal(maskHandle("+19168204640"), "***4640");
  assert.equal(maskHandle("+1 (916) 820-4640"), "***4640");
  assert.equal(maskHandle("bob@example.com"), "***");
  assert.equal(maskHandle(""), "(none)");
});

test("log sanitizing never leaves a full phone number or email", () => {
  const line = sanitizeMessage("sent to +19168204640 from bob@example.com");
  assert.equal(line.includes("9168204640"), false);
  assert.equal(line.includes("bob@example.com"), false);
  assert.equal(line.includes("***4640"), true);
});
