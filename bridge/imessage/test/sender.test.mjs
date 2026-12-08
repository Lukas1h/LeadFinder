import test from "node:test";
import assert from "node:assert/strict";
import { sentFromLine } from "../lib/accounts.mjs";

const LINE = "+19168204640";
const APPLE_ID = "hahn.media.cali@icloud.com";

test("iMessage row from the line's number and Apple ID passes", () => {
  const row = { account: "E:hahn.media.cali@icloud.com", destinationCallerId: "+19168204640" };
  assert.equal(sentFromLine(row, LINE, APPLE_ID).ok, true);
});

test("iMessage row sent from the Apple ID's email fails", () => {
  const row = { account: "E:hahn.media.cali@icloud.com", destinationCallerId: "hahn.media.cali@icloud.com" };
  assert.deepEqual(sentFromLine(row, LINE, APPLE_ID), { ok: false, reason: "sent from wrong number" });
});

test("row from another number fails (the 541)", () => {
  const row = { account: "E:lukas@lukashahn.art", destinationCallerId: "+15414303372" };
  assert.equal(sentFromLine(row, LINE, APPLE_ID).ok, false);
});

test("right number under a different Apple ID fails", () => {
  const row = { account: "E:lukas@lukashahn.art", destinationCallerId: "+19168204640" };
  assert.deepEqual(sentFromLine(row, LINE, APPLE_ID), { ok: false, reason: "signed into the wrong Apple ID" });
});

test("SMS row carrying the phone in account passes", () => {
  const row = { account: "P:+19168204640", destinationCallerId: "" };
  assert.equal(sentFromLine(row, LINE, APPLE_ID).ok, true);
});

test("no Apple ID configured only checks the number", () => {
  const row = { account: "E:someone@icloud.com", destinationCallerId: "+1 (916) 820-4640" };
  assert.equal(sentFromLine(row, LINE, null).ok, true);
});
