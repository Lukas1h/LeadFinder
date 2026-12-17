/**
 * Pure per-line verdict for a deliverability run. No database.
 *
 * One run texts a short code from every line to the other lines and to the
 * Twilio receiver (real SMS). A line fails when none of its sent test texts
 * arrived, when its Twilio row is missing (iMessage between lines can hide an
 * SMS block), or when none of the test texts sent to it arrived. A line whose
 * every outgoing row was never taken by the bridge (not_sent) is offline.
 */

export type DeliverabilityStatus = "pending" | "received" | "missing" | "not_sent";

export interface DeliverabilityRow {
  fromLineId: string | null;
  toLineId: string | null;
  status: DeliverabilityStatus | string;
}

export interface LineVerdict {
  lineId: string;
  /** Row counts from this line, excluding rows that were never sent. */
  sendsTotal: number;
  sendsReceived: number;
  /** Row counts to this line, excluding rows that were never sent. */
  recvsTotal: number;
  recvsReceived: number;
  /** This line's row to the Twilio receiver was sent but never received. */
  twilioMissing: boolean;
  sendFail: boolean;
  receiveFail: boolean;
  /** Every outgoing row from this line was not_sent (the bridge never took it). */
  offline: boolean;
  /** Not failing and not offline. */
  passed: boolean;
}

function isEvaluatedStatus(status: string): boolean {
  return status === "received" || status === "missing";
}

/** The verdict for one sender line from the run's rows. */
export function lineVerdict(lineId: string, rows: readonly DeliverabilityRow[]): LineVerdict {
  const outbound = rows.filter((row) => row.fromLineId === lineId);
  const inbound = rows.filter((row) => row.toLineId === lineId);

  const sends = outbound.filter((row) => isEvaluatedStatus(row.status));
  const recvs = inbound.filter((row) => isEvaluatedStatus(row.status));
  const sendsReceived = sends.filter((row) => row.status === "received").length;
  const recvsReceived = recvs.filter((row) => row.status === "received").length;

  const twilioMissing = outbound.some((row) => row.toLineId == null && row.status === "missing");
  const sendFail = (sends.length > 0 && sendsReceived === 0) || twilioMissing;
  const receiveFail = recvs.length > 0 && recvsReceived === 0;
  const offline = outbound.length > 0 && outbound.every((row) => row.status === "not_sent");

  return {
    lineId,
    sendsTotal: sends.length,
    sendsReceived,
    recvsTotal: recvs.length,
    recvsReceived,
    twilioMissing,
    sendFail,
    receiveFail,
    offline,
    passed: !sendFail && !receiveFail && !offline,
  };
}

/** The sender lines to judge in a run: every distinct fromLineId in its rows. */
export function senderLineIds(rows: readonly DeliverabilityRow[]): string[] {
  const ids = new Set<string>();
  for (const row of rows) {
    if (row.fromLineId) ids.add(row.fromLineId);
  }
  return [...ids];
}
