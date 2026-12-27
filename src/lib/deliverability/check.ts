/**
 * Texting-line deliverability checks (server-only).
 *
 * Each run queues one short coded text from every line to the other lines and
 * (when DELIVERABILITY_TWILIO_NUMBER is set) to the Twilio receiver, then looks
 * for the code on the other side. A line whose texts don't arrive, that can't
 * send real SMS to Twilio, or that receives none of the other lines' texts is
 * held for the day. The pure per-line decision logic lives in verdict.ts.
 */

import { randomInt, randomUUID } from "node:crypto";
import { and, asc, desc, eq, gte, inArray, isNull, like } from "drizzle-orm";
import { db } from "@/db";
import {
  deliverabilityChecks,
  imessageLines,
  imessageMessages,
  imessageOutbox,
  type ImessageLine,
} from "@/db/schema";
import {
  addLocalDays,
  nextDayWindowStart,
  startOfLocalDay,
  type PacingLine,
} from "@/lib/autoOutreach/pacing";
import { recordBridgeEvents, type NewBridgeEvent } from "@/lib/bridgeEvents";
import { getMarkets } from "@/lib/marketsData";
import { toE164 } from "@/lib/phoneLineType";
import { notifyOutreachHeld } from "@/lib/push";
import { lineVerdict, senderLineIds, type LineVerdict } from "./verdict";

export type DeliverabilityReason = "morning" | "midday" | "health_hold" | "manual";

export interface DeliverabilityRunResult {
  runId: string;
  rows: (typeof deliverabilityChecks.$inferSelect)[];
}

export interface DeliverabilityEvaluationSummary {
  /** Unevaluated check rows looked at in this pass. */
  rowsChecked: number;
  /** Runs whose rows all settled and were acted on in this pass. */
  runsEvaluated: number;
  heldLineIds: string[];
  passedLineIds: string[];
  offlineLineIds: string[];
}

type CheckRow = typeof deliverabilityChecks.$inferSelect;
type OutboxState = Pick<
  typeof imessageOutbox.$inferSelect,
  "id" | "status" | "sentAt" | "createdAt" | "sendAfter"
>;

const RUN_DEDUPE_MS = 2 * 60 * 60 * 1000;
const MAX_ROWS_PER_RUN = 30;
/** One line's test texts are spaced 20 s apart so the bridge isn't flooded. */
const STAGGER_MS = 20 * 1000;
/** An outbox row still pending/sending this long after the run never got sent. */
const NOT_CLAIMED_MS = 20 * 60 * 1000;
/** Inbound texts can land a little before our row timestamp (clock skew). */
const RECEIPT_GRACE_MS = 60 * 1000;
/** A sent test text must be seen on the other side within this long. */
const MISSING_AFTER_MS = 15 * 60 * 1000;

const CHECK_BODIES: ((token: string) => string)[] = [
  (token) => `test ${token}`,
  (token) => `ok ${token}`,
  (token) => `code ${token}`,
  (token) => `check ${token} 👍`,
  (token) => `hey ${token}`,
  (token) => `ping ${token}`,
  (token) => `hi ${token}`,
  (token) => `quick ${token}`,
  (token) => `try ${token}`,
  (token) => `yo ${token}`,
  (token) => `hello ${token}`,
  (token) => `just ${token}`,
];

function nextToken(used: Set<string>): string {
  for (let attempt = 0; attempt < 10_000; attempt++) {
    const token = String(randomInt(0, 1_000_000)).padStart(6, "0");
    if (!used.has(token)) {
      used.add(token);
      return token;
    }
  }
  throw new Error("deliverability: no unused token found");
}

function twilioReceiver(): string | null {
  const raw = process.env.DELIVERABILITY_TWILIO_NUMBER?.trim();
  return raw ? toE164(raw) ?? raw : null;
}

/**
 * Queues a deliverability run: from each sender line (all bridge lines, or
 * opts.onlyLineIds) to every other bridge line plus the Twilio receiver.
 * Returns null when a run with the same reason was created in the last 2 hours.
 */
export async function startDeliverabilityRun(
  reason: DeliverabilityReason,
  opts?: { onlyLineIds?: string[]; force?: boolean }
): Promise<DeliverabilityRunResult | null> {
  const now = new Date();
  const since = new Date(now.getTime() - RUN_DEDUPE_MS);

  // `force` (the Server page's button) skips the 2-hour dedupe.
  const [recent] = opts?.force ? [] : await db
    .select({ id: deliverabilityChecks.id })
    .from(deliverabilityChecks)
    .where(
      and(
        eq(deliverabilityChecks.reason, reason),
        gte(deliverabilityChecks.createdAt, since),
        // A health-hold run is per line: another line's hold mustn't skip it.
        ...(opts?.onlyLineIds?.length ? [inArray(deliverabilityChecks.fromLineId, opts.onlyLineIds)] : [])
      )
    )
    .limit(1);
  if (recent) return null;

  const [allLines, existingTokens] = await Promise.all([
    db
      .select()
      .from(imessageLines)
      .where(eq(imessageLines.kind, "imessage_bridge"))
      .orderBy(asc(imessageLines.createdAt)),
    // The DB column is unique across all rows, so avoid every token ever used
    // (not just the current unevaluated ones) or an old row would reject us.
    db
      .select({ token: deliverabilityChecks.token })
      .from(deliverabilityChecks)
      .where(gte(deliverabilityChecks.createdAt, new Date(now.getTime() - 400 * 86_400_000))),
  ]);

  const only = opts?.onlyLineIds ? new Set(opts.onlyLineIds) : null;
  const senders = only ? allLines.filter((line) => only.has(line.id)) : allLines;
  const twilio = twilioReceiver();
  const usedTokens = new Set(existingTokens.map((row) => row.token));
  const runId = randomUUID();
  const rows: CheckRow[] = [];

  for (const sender of senders) {
    const receivers: { toLineId: string | null; toPhone: string }[] = allLines
      .filter((line) => line.id !== sender.id)
      .map((line) => ({ toLineId: line.id, toPhone: line.phone }));
    if (twilio) receivers.push({ toLineId: null, toPhone: twilio });

    for (let i = 0; i < receivers.length; i++) {
      if (rows.length >= MAX_ROWS_PER_RUN) break;
      const receiver = receivers[i];
      const token = nextToken(usedTokens);
      const body = CHECK_BODIES[randomInt(0, CHECK_BODIES.length)](token);
      const sendAfter = new Date(now.getTime() + i * STAGGER_MS);

      const [outbox] = await db
        .insert(imessageOutbox)
        .values({
          lineId: sender.id,
          kind: "check",
          recipientPhone: receiver.toPhone,
          parts: [body],
          status: "pending",
          sendAfter,
        })
        .returning({ id: imessageOutbox.id });

      try {
        const [check] = await db
          .insert(deliverabilityChecks)
          .values({
            runId,
            reason,
            fromLineId: sender.id,
            fromPhone: sender.phone,
            toLineId: receiver.toLineId,
            toPhone: receiver.toPhone,
            token,
            body,
            outboxId: outbox.id,
            status: "pending",
          })
          .returning();
        rows.push(check);
      } catch (err) {
        // Don't leave a real test text queued without its check row.
        try {
          await db
            .delete(imessageOutbox)
            .where(and(eq(imessageOutbox.id, outbox.id), eq(imessageOutbox.status, "pending")));
        } catch (cleanupError) {
          console.error("deliverability: orphan outbox cleanup failed", outbox.id, cleanupError);
        }
        throw err;
      }
    }
    if (rows.length >= MAX_ROWS_PER_RUN) break;
  }

  return { runId, rows };
}

/**
 * The Twilio webhook reporting an inbound SMS: matches the pending (or
 * previously missing) Twilio-row check from that sender whose token is in the
 * body and marks it received.
 */
export async function markTwilioReceipt(
  from: string,
  body: string,
  at: Date
): Promise<{ id: string } | null> {
  const fromPhone = toE164(from.trim());
  if (!fromPhone || !body) return null;

  const candidates = await db
    .select({
      id: deliverabilityChecks.id,
      token: deliverabilityChecks.token,
    })
    .from(deliverabilityChecks)
    .where(
      and(
        isNull(deliverabilityChecks.toLineId),
        eq(deliverabilityChecks.fromPhone, fromPhone),
        inArray(deliverabilityChecks.status, ["pending", "missing"])
      )
    )
    .orderBy(desc(deliverabilityChecks.createdAt))
    .limit(50);

  const match = candidates.find((row) => body.includes(row.token));
  if (!match) return null;

  const [updated] = await db
    .update(deliverabilityChecks)
    .set({ status: "received", receivedAt: at })
    .where(
      and(
        eq(deliverabilityChecks.id, match.id),
        inArray(deliverabilityChecks.status, ["pending", "missing"])
      )
    )
    .returning({ id: deliverabilityChecks.id });
  return updated ?? null;
}

function failureDetail(verdict: LineVerdict): string {
  const parts: string[] = [];
  if (verdict.sendFail) {
    const missed = verdict.sendsTotal - verdict.sendsReceived;
    parts.push(
      `${missed} of ${verdict.sendsTotal} test texts from this line didn't arrive${
        verdict.twilioMissing ? " (Twilio SMS test missing)" : ""
      }.`
    );
  }
  if (verdict.receiveFail) {
    const missed = verdict.recvsTotal - verdict.recvsReceived;
    parts.push(`${missed} of ${verdict.recvsTotal} test texts to this line didn't arrive.`);
  }
  return parts.join(" ") || "Deliverability check failed.";
}

/**
 * Settles test rows and acts on any run whose rows all have a final status:
 * holds failing lines for the day, records bridge events, and pushes the
 * health_hold "texts are arriving" notice for a line that passed.
 */
export async function evaluateDeliverability(
  now: Date = new Date()
): Promise<DeliverabilityEvaluationSummary> {
  const summary: DeliverabilityEvaluationSummary = {
    rowsChecked: 0,
    runsEvaluated: 0,
    heldLineIds: [],
    passedLineIds: [],
    offlineLineIds: [],
  };

  const initialRows = await db
    .select()
    .from(deliverabilityChecks)
    .where(isNull(deliverabilityChecks.evaluatedAt))
    .orderBy(asc(deliverabilityChecks.createdAt));
  summary.rowsChecked = initialRows.length;
  if (initialRows.length === 0) return summary;

  const outboxIds = [
    ...new Set(
      initialRows
        .map((row) => row.outboxId)
        .filter((id): id is string => typeof id === "string" && id.length > 0)
    ),
  ];
  const outboxRows: OutboxState[] =
    outboxIds.length > 0
      ? await db
          .select({
            id: imessageOutbox.id,
            status: imessageOutbox.status,
            sentAt: imessageOutbox.sentAt,
            createdAt: imessageOutbox.createdAt,
            sendAfter: imessageOutbox.sendAfter,
          })
          .from(imessageOutbox)
          .where(inArray(imessageOutbox.id, outboxIds))
      : [];
  const outboxById = new Map(outboxRows.map((row) => [row.id, row]));

  const rowsById = new Map<string, CheckRow>();
  for (const row of initialRows) rowsById.set(row.id, { ...row });

  const updateRow = async (
    id: string,
    changes: Partial<Pick<CheckRow, "status" | "sentAt" | "receivedAt">>
  ): Promise<void> => {
    await db
      .update(deliverabilityChecks)
      .set(changes)
      .where(eq(deliverabilityChecks.id, id));
    const current = rowsById.get(id);
    if (current) rowsById.set(id, { ...current, ...changes });
  };

  for (const row of initialRows) {
    const current = rowsById.get(row.id);
    if (!current) continue;

    if (current.status !== "pending") {
      // Twilio webhook receipts can arrive before the bridge posts its result.
      if (current.status === "received" && !current.sentAt && current.outboxId) {
        const outbox = outboxById.get(current.outboxId);
        if (outbox?.status === "sent") {
          await updateRow(current.id, { sentAt: outbox.sentAt ?? now });
        }
      }
      continue;
    }

    const outbox = current.outboxId ? outboxById.get(current.outboxId) : undefined;
    if (!outbox) {
      await updateRow(current.id, { status: "not_sent" });
      continue;
    }

    if (outbox.status === "failed") {
      await updateRow(current.id, { status: "not_sent" });
      continue;
    }

    if (outbox.status === "pending" || outbox.status === "sending") {
      // Counted from when the row became claimable, not when it was queued.
      const claimableAt = Math.max(current.createdAt.getTime(), outbox.sendAfter?.getTime() ?? 0);
      if (now.getTime() - claimableAt >= NOT_CLAIMED_MS) {
        await updateRow(current.id, { status: "not_sent" });
        if (outbox.status === "pending") {
          await db
            .update(imessageOutbox)
            .set({ status: "cancelled", error: "deliverability check: line offline" })
            .where(
              and(
                eq(imessageOutbox.id, outbox.id),
                eq(imessageOutbox.status, "pending")
              )
            );
        }
      }
      continue;
    }

    if (outbox.status !== "sent") {
      await updateRow(current.id, { status: "not_sent" });
      continue;
    }

    const sentAt = outbox.sentAt ?? current.sentAt ?? now;

    if (current.toLineId) {
      const [inbound] = await db
        .select({ sentAt: imessageMessages.sentAt })
        .from(imessageMessages)
        .where(
          and(
            eq(imessageMessages.direction, "in"),
            eq(imessageMessages.lineId, current.toLineId),
            eq(imessageMessages.handle, current.fromPhone),
            like(imessageMessages.body, `%${current.token}%`),
            gte(
              imessageMessages.sentAt,
              new Date(current.createdAt.getTime() - RECEIPT_GRACE_MS)
            )
          )
        )
        .orderBy(asc(imessageMessages.sentAt))
        .limit(1);

      if (inbound) {
        await updateRow(current.id, {
          status: "received",
          sentAt,
          receivedAt: inbound.sentAt,
        });
        continue;
      }
    }

    if (now.getTime() - sentAt.getTime() >= MISSING_AFTER_MS) {
      await updateRow(current.id, { status: "missing", sentAt });
    } else if (!current.sentAt) {
      await updateRow(current.id, { sentAt });
    }
  }

  const rowsByRun = new Map<string, CheckRow[]>();
  for (const row of rowsById.values()) {
    const list = rowsByRun.get(row.runId) ?? [];
    list.push(row);
    rowsByRun.set(row.runId, list);
  }

  for (const [runId, runRows] of rowsByRun) {
    if (runRows.some((row) => row.status === "pending")) continue;

    // Claim the run once: only one evaluator gets rows back from the
    // conditional update, so holds/events/pushes can't be applied twice.
    const claimed = await db
      .update(deliverabilityChecks)
      .set({ evaluatedAt: now })
      .where(
        and(
          eq(deliverabilityChecks.runId, runId),
          isNull(deliverabilityChecks.evaluatedAt)
        )
      )
      .returning({ id: deliverabilityChecks.id });
    if (claimed.length === 0) continue;
    summary.runsEvaluated++;

    const reason = runRows[0]?.reason ?? "manual";
    const senderIds = senderLineIds(runRows);
    if (senderIds.length === 0) continue;

    const lineRows = await db
      .select()
      .from(imessageLines)
      .where(inArray(imessageLines.id, senderIds));
    const lineById = new Map<string, ImessageLine>(lineRows.map((line) => [line.id, line]));
    const events: NewBridgeEvent[] = [];

    for (const lineId of senderIds) {
      const line = lineById.get(lineId);
      if (!line) continue;

      const verdict = lineVerdict(lineId, runRows);
      const dedupeKey = `deliv:${runId}:${lineId}`;
      let label: string | null = null;
      const getLabel = async (): Promise<string> => {
        if (label != null) return label;
        try {
          const mk = await getMarkets();
          label = mk.label(line.marketKey) || line.label || line.phone;
        } catch {
          label = line.label || line.phone;
        }
        return label;
      };
      const data = {
        runId,
        reason,
        lineId,
        sendsTotal: verdict.sendsTotal,
        sendsReceived: verdict.sendsReceived,
        recvsTotal: verdict.recvsTotal,
        recvsReceived: verdict.recvsReceived,
        twilioMissing: verdict.twilioMissing,
        offline: verdict.offline,
      };

      if (verdict.offline) {
        summary.offlineLineIds.push(lineId);
        const lineLabel = await getLabel();
        events.push({
          kind: "deliverability",
          severity: "warn",
          at: now,
          lineId,
          title: `${lineLabel}: offline during deliverability check`,
          detail: "The line never took its test texts (outbox rows stayed pending).",
          data,
          dedupeKey,
        });
        continue;
      }

      if (verdict.sendFail || verdict.receiveFail) {
        summary.heldLineIds.push(lineId);
        const heldUntil =
          nextDayWindowStart(line as PacingLine, now) ??
          addLocalDays(startOfLocalDay(now, line.timeZone), 1, line.timeZone);
        const heldReason = verdict.sendFail
          ? "Deliverability check: texts from this line didn't arrive"
          : "Deliverability check: this line didn't receive texts";
        await db
          .update(imessageLines)
          .set({ heldUntil, heldReason })
          .where(eq(imessageLines.id, line.id));

        const lineLabel = await getLabel();
        const detail = failureDetail(verdict);
        try {
          await notifyOutreachHeld(
            `${lineLabel} texts not arriving`,
            detail,
            line.marketKey ?? ""
          );
        } catch (err) {
          console.error("deliverability hold push failed", line.id, err);
        }
        events.push({
          kind: "deliverability",
          severity: "error",
          at: now,
          lineId,
          title: `${lineLabel} texts not arriving`,
          detail,
          data: { ...data, heldUntil: heldUntil.toISOString(), heldReason },
          dedupeKey,
        });
        continue;
      }

      summary.passedLineIds.push(lineId);
      events.push({
        kind: "deliverability",
        severity: "info",
        at: now,
        lineId,
        title: "Deliverability check passed",
        detail: `${verdict.sendsReceived} of ${verdict.sendsTotal} test texts arrived, ${verdict.recvsReceived} of ${verdict.recvsTotal} received.`,
        data,
        dedupeKey,
      });

      if (reason === "health_hold") {
        const lineLabel = await getLabel();
        try {
          await notifyOutreachHeld(
            `${lineLabel}: texts are arriving`,
            "The deliverability check passed — today's low replies look like a slow day, not a block. Still held for today; open Leads to keep sending.",
            line.marketKey ?? ""
          );
        } catch (err) {
          console.error("deliverability passed push failed", line.id, err);
        }
      }
    }

    try {
      await recordBridgeEvents(events);
    } catch (err) {
      console.error("deliverability bridge events failed", runId, err);
    }
  }

  return summary;
}