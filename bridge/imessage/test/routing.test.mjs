import test from "node:test";
import assert from "node:assert/strict";

import {
  checkSmsSender,
  decidePartOneMode,
  isServiceRow,
} from "../lib/routing.mjs";

test("part 1 refusal switches the job to SMS", () => {
  assert.equal(decidePartOneMode({ refused: true }), "switch-sms");
});

test("a non-zero iMessage row error switches the job to SMS", () => {
  assert.equal(decidePartOneMode({ rows: [{ error: 22 }] }), "switch-sms");
  assert.equal(decidePartOneMode({ rows: [{ error: "22" }] }), "switch-sms");
});

test("delivered, pending, missing or null-error rows continue on iMessage", () => {
  assert.equal(
    decidePartOneMode({ rows: [{ error: 0, dateDelivered: 123 }] }),
    "continue-imessage",
  );
  assert.equal(
    decidePartOneMode({ rows: [{ error: 0, dateDelivered: 0 }] }),
    "continue-imessage",
  );
  assert.equal(decidePartOneMode({ rows: [] }), "continue-imessage");
  assert.equal(decidePartOneMode({ row: null }), "continue-imessage");
  assert.equal(decidePartOneMode({ rows: [{ error: null }] }), "continue-imessage");
});

test("the singular row form is supported for the mode decision", () => {
  assert.equal(decidePartOneMode({ row: { error: 5 } }), "switch-sms");
  assert.equal(decidePartOneMode({ row: { error: 0 } }), "continue-imessage");
});

test("SMS sender: expected number in account", () => {
  assert.deepEqual(
    checkSmsSender({
      expectedPhone: "+19168204640",
      account: "P:+19168204640",
      destinationCallerId: null,
    }).ok,
    true,
  );
});

test("SMS sender: expected number in destination_caller_id", () => {
  assert.deepEqual(
    checkSmsSender({
      expectedPhone: "+19168204640",
      account: "E:hahn.media.cali@icloud.com",
      destinationCallerId: "+19168204640",
    }).ok,
    true,
  );
});

test("SMS sender: another phone number instead is a wrong-number failure", () => {
  const result = checkSmsSender({
    expectedPhone: "+19168204640",
    account: "P:+19165551234",
    destinationCallerId: "+19165551234",
  });
  assert.equal(result.ok, false);
  assert.equal(result.reason, "wrong-number");
});

test("SMS sender: formatting and 10-digit variants still match", () => {
  assert.equal(
    checkSmsSender({
      expectedPhone: "+1 (916) 820-4640",
      account: "P:9168204640",
      destinationCallerId: null,
    }).ok,
    true,
  );
  assert.equal(
    checkSmsSender({
      expectedPhone: "9168204640",
      account: null,
      destinationCallerId: "+1-916-820-4640",
    }).ok,
    true,
  );
});

test("SMS sender: expected number in either field is enough", () => {
  assert.equal(
    checkSmsSender({
      expectedPhone: "+19168204640",
      account: "P:+19168204640",
      destinationCallerId: "+19165551234",
    }).ok,
    true,
  );
});

test("SMS sender: no readable phone number is unverified, not a success", () => {
  const result = checkSmsSender({
    expectedPhone: "+19168204640",
    account: "E:user1234567@example.com",
    destinationCallerId: null,
  });
  assert.equal(result.ok, false);
  assert.equal(result.reason, "unverified");
});

test("SMS sender: missing expected phone cannot be verified", () => {
  assert.equal(
    checkSmsSender({ expectedPhone: "", account: null, destinationCallerId: null }).ok,
    false,
  );
});

test("service rows compare case-insensitively", () => {
  assert.equal(isServiceRow({ service: "SMS" }, "sms"), true);
  assert.equal(isServiceRow({ service: "iMessage" }, "iMessage"), true);
  assert.equal(isServiceRow({ service: "iMessage" }, "SMS"), false);
  assert.equal(isServiceRow({ service: null }, "SMS"), false);
});

test("an RCS upgrade confirms the SMS fallback", () => {
  assert.equal(isServiceRow({ service: "RCS" }, "sms"), true);
  assert.equal(isServiceRow({ service: "rcs" }, "SMS"), true);
  // It is still not an iMessage row for the part-1 probe.
  assert.equal(isServiceRow({ service: "RCS" }, "iMessage"), false);
});
