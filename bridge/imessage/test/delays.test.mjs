import test from "node:test";
import assert from "node:assert/strict";

import { MAX_PART_DELAY_MS, parseDelays } from "../lib/delays.mjs";

test("accepts one delay per part", () => {
  const delays = [0, 1200, MAX_PART_DELAY_MS];
  const parsed = parseDelays(delays, 3);
  assert.deepEqual(parsed, [0, 1200, MAX_PART_DELAY_MS]);
  assert.notEqual(parsed, delays); // a copy, never the server's array
});

test("missing or malformed delays are ignored as a whole", () => {
  assert.equal(parseDelays(undefined, 2), null);
  assert.equal(parseDelays(null, 2), null);
  assert.equal(parseDelays("0,1000", 2), null);
  assert.equal(parseDelays({ 0: 0, 1: 1000 }, 2), null);
  assert.equal(parseDelays([0], 2), null); // length mismatch
  assert.equal(parseDelays([0, 1000, 2000], 2), null);
  assert.equal(parseDelays([], 0), null); // no parts
  assert.equal(parseDelays([0], 1.5), null);
});

test("every value must be a non-negative whole number of milliseconds", () => {
  assert.equal(parseDelays([0, -1], 2), null);
  assert.equal(parseDelays([0, 1000.5], 2), null);
  assert.equal(parseDelays([0, "1000"], 2), null);
  assert.equal(parseDelays([0, Number.NaN], 2), null);
  assert.equal(parseDelays([0, Number.POSITIVE_INFINITY], 2), null);
  assert.equal(parseDelays([0, MAX_PART_DELAY_MS + 1], 2), null);
  assert.deepEqual(parseDelays([0, 0], 2), [0, 0]); // zero pauses are valid
});
