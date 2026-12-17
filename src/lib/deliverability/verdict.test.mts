// Tests for src/lib/deliverability/verdict.ts (pure deliverability verdicts). No DB.
// Run: npx tsx src/lib/deliverability/verdict.test.mts
import assert from "node:assert/strict";
import { lineVerdict, senderLineIds, type DeliverabilityRow } from "./verdict";

let passed = 0;
const t = (name: string, fn: () => void) => {
  fn();
  passed++;
  console.log(`ok - ${name}`);
};

const LINE_A = "line-a";
const LINE_B = "line-b";

function row(
  fromLineId: string | null,
  toLineId: string | null,
  status: DeliverabilityRow["status"]
): DeliverabilityRow {
  return { fromLineId, toLineId, status };
}

t("all sends and receives arrived: passes with counts", () => {
  const rows = [
    row(LINE_A, LINE_B, "received"),
    row(LINE_A, null, "received"), // Twilio receiver
    row(LINE_B, LINE_A, "received"),
    row(LINE_B, null, "received"),
  ];
  const verdict = lineVerdict(LINE_A, rows);
  assert.equal(verdict.offline, false);
  assert.equal(verdict.sendFail, false);
  assert.equal(verdict.receiveFail, false);
  assert.equal(verdict.passed, true);
  assert.equal(verdict.twilioMissing, false);
  assert.equal(verdict.sendsTotal, 2);
  assert.equal(verdict.sendsReceived, 2);
  assert.equal(verdict.recvsTotal, 1);
  assert.equal(verdict.recvsReceived, 1);
});

t("send fail when no sent test text arrived", () => {
  const rows = [
    row(LINE_A, LINE_B, "missing"),
    row(LINE_A, null, "missing"),
    row(LINE_B, LINE_A, "received"),
  ];
  const verdict = lineVerdict(LINE_A, rows);
  assert.equal(verdict.sendFail, true);
  assert.equal(verdict.receiveFail, false);
  assert.equal(verdict.passed, false);
  assert.equal(verdict.sendsTotal, 2);
  assert.equal(verdict.sendsReceived, 0);
});

t("send fail when at least one send arrived", () => {
  const rows = [
    row(LINE_A, LINE_B, "received"),
    row(LINE_A, null, "received"),
    row(LINE_B, LINE_A, "received"),
  ];
  const verdict = lineVerdict(LINE_A, rows);
  assert.equal(verdict.sendFail, false);
  assert.equal(verdict.passed, true);
});

t("missing Twilio row fails sending even when line-to-line texts arrived", () => {
  const rows = [
    row(LINE_A, LINE_B, "received"),
    row(LINE_A, null, "missing"),
    row(LINE_B, LINE_A, "received"),
  ];
  const verdict = lineVerdict(LINE_A, rows);
  assert.equal(verdict.twilioMissing, true);
  assert.equal(verdict.sendFail, true);
  assert.equal(verdict.sendsReceived, 1);
  assert.equal(verdict.passed, false);
});

t("not_sent Twilio row is not a send fail (offline is separate)", () => {
  const rows = [
    row(LINE_A, LINE_B, "received"),
    row(LINE_A, null, "not_sent"),
    row(LINE_B, LINE_A, "received"),
  ];
  const verdict = lineVerdict(LINE_A, rows);
  assert.equal(verdict.twilioMissing, false);
  assert.equal(verdict.sendFail, false);
  assert.equal(verdict.offline, false);
  assert.equal(verdict.passed, true);
});

t("receive fail when none of the incoming test texts arrived", () => {
  const rows = [
    row(LINE_A, LINE_B, "received"),
    row(LINE_B, LINE_A, "missing"),
  ];
  const verdict = lineVerdict(LINE_A, rows);
  assert.equal(verdict.receiveFail, true);
  assert.equal(verdict.sendFail, false);
  assert.equal(verdict.offline, false);
  assert.equal(verdict.passed, false);
  assert.equal(verdict.recvsTotal, 1);
  assert.equal(verdict.recvsReceived, 0);
});

t("receive passes when one incoming text arrived", () => {
  const rows = [
    row(LINE_A, LINE_B, "received"),
    row(LINE_B, LINE_A, "received"),
    row("line-c", LINE_A, "missing"),
  ];
  const verdict = lineVerdict(LINE_A, rows);
  assert.equal(verdict.receiveFail, false);
  assert.equal(verdict.passed, true);
  assert.equal(verdict.recvsTotal, 2);
  assert.equal(verdict.recvsReceived, 1);
});

t("offline when every outgoing row is not_sent, even if inbound rows are missing", () => {
  const rows = [
    row(LINE_A, LINE_B, "not_sent"),
    row(LINE_A, null, "not_sent"),
    // Other lines sent to A, but A's bridge never uploaded the inbound texts.
    row(LINE_B, LINE_A, "missing"),
  ];
  const verdict = lineVerdict(LINE_A, rows);
  assert.equal(verdict.offline, true);
  assert.equal(verdict.passed, false);
  assert.equal(verdict.sendsTotal, 0);
});

t("not offline when at least one outgoing row was sent", () => {
  const rows = [
    row(LINE_A, LINE_B, "received"),
    row(LINE_A, null, "not_sent"),
  ];
  const verdict = lineVerdict(LINE_A, rows);
  assert.equal(verdict.offline, false);
  assert.equal(verdict.passed, true);
});

t("senderLineIds lists distinct senders, ignoring receiver-only lines", () => {
  const rows = [
    row(LINE_A, LINE_B, "received"),
    row(LINE_A, null, "received"),
    row("line-c", LINE_B, "received"),
  ];
  assert.deepEqual(senderLineIds(rows).sort(), [LINE_A, "line-c"].sort());
});

console.log(`${passed} passed`);
