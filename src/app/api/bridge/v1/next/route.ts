import { NextResponse } from "next/server";
import { PORTFOLIO_LINK_PLACEHOLDER } from "@/lib/messageTemplate";
import { and, eq, isNull, lt, lte, or, sql } from "drizzle-orm";
import { db } from "@/db";
import { imessageLines, imessageOutbox } from "@/db/schema";
import { requireBridgeLine } from "@/lib/autoOutreach/bridgeAuth";
import { dispatchDueRuns } from "@/lib/autoReply/dispatch";
import { dispatchDueRuns as dispatchDueAutomationRuns } from "@/lib/automations/runtime";
import { coldGapMs, coldSendDue } from "@/lib/autoOutreach/pacing";
import { claimNextCold } from "@/lib/autoOutreach/pick";
import { countColdSentToday } from "@/lib/autoOutreach/status";
import { checkLineHealth } from "@/lib/autoOutreach/healthDb";
import type { HealthResult } from "@/lib/autoOutreach/health";

/** A claimed row still "sending" after this long died with its bridge. */
const BRIDGE_TIMEOUT_MS = 10 * 60 * 1000;
const BRIDGE_TIMEOUT_REASON = "bridge timeout";

interface ClaimedJob {
  id: string;
  recipient_phone: string;
  parts: string[];
  /** Milliseconds before each part (same length as parts, first 0), when the row has them. */
  part_delays_ms?: unknown;
  /** jsonb in Postgres; the Neon driver normally parses it, but tolerate a string. */
  attachments?: unknown;
  [key: string]: unknown;
}

/**
 * The row's per-part pauses, only when they are exactly as long as the parts
 * and each is a sane delay (0–15 s). Anything else is dropped so the bridge
 * falls back to its own pause rather than waiting on bad data.
 */
function claimedDelays(value: unknown, parts: string[]): number[] | null {
  if (!Array.isArray(value) || value.length !== parts.length) return null;
  const delays = value.map((entry) =>
    typeof entry === "number" && Number.isFinite(entry) ? Math.round(entry) : NaN
  );
  if (delays.some((delay) => !Number.isInteger(delay) || delay < 0 || delay > 15000)) return null;
  return delays;
}

function claimedAttachments(value: unknown): { name?: unknown; contentType?: unknown }[] {
  if (Array.isArray(value)) return value as { name?: unknown; contentType?: unknown }[];
  if (typeof value === "string") {
    try {
      const parsed: unknown = JSON.parse(value);
      return Array.isArray(parsed) ? (parsed as { name?: unknown; contentType?: unknown }[]) : [];
    } catch {
      return [];
    }
  }
  return [];
}

/**
 * The bridge asking for something to send. Manual texts go first, then
 * warm-up texts and deliverability-check texts whose `send_after` has passed
 * (scripts/warmup-lines.mts, lib/deliverability/), then (only when pacing
 * allows) one new cold text, created and claimed in this call.
 *
 * Manual rows are claimed with a single conditional UPDATE so two bridges (or
 * two pollers on one Mac) can't take the same text.
 */
export async function POST(req: Request) {
  const auth = await requireBridgeLine(req);
  if (auth instanceof Response) return auth;
  const line = auth;

  try {
    const now = new Date();

    // A row that has been "sending" for 10 minutes lost its bridge. Report it
    // failed and never resend it on its own — the message may well have gone.
    await db
      .update(imessageOutbox)
      .set({ status: "failed", error: BRIDGE_TIMEOUT_REASON })
      .where(
        and(
          eq(imessageOutbox.status, "sending"),
          lt(imessageOutbox.claimedAt, new Date(now.getTime() - BRIDGE_TIMEOUT_MS))
        )
      );

    // Auto replies whose 2-10 minute delay is up become manual outbox rows
    // now, so the claim below picks them up in this same poll.
    try {
      await dispatchDueRuns(now);
    } catch (err) {
      console.error("auto-reply dispatch failed", err);
    }

    // Automation runs due now become manual outbox rows on this same poll, so
    // the claim below can pick them up without waiting for the cron.
    try {
      await dispatchDueAutomationRuns(now);
    } catch (err) {
      console.error("automation dispatch failed", err);
    }

    const manual = await db.execute<ClaimedJob>(sql`
      update ${imessageOutbox}
         set status = 'sending', claimed_at = now(), attempts = attempts + 1
       where id = (
         select id from ${imessageOutbox}
          where line_id = ${line.id}::uuid and status = 'pending'
            and (kind = 'manual' or (kind in ('warmup', 'check') and send_after <= now()))
          order by (kind <> 'manual'), coalesce(send_after, created_at)
          limit 1
          for update skip locked
       )
      returning id, kind, recipient_phone, parts, part_delays_ms, attachments`);

    const manualRow = manual.rows[0];
    // Backstop: the "no portfolio page yet" sentinel must never be texted.
    // Every queue path swaps it for the created page's URL; fail the row if one didn't.
    if (manualRow && (manualRow.parts ?? []).some((part) => typeof part === "string" && part.includes(PORTFOLIO_LINK_PLACEHOLDER))) {
      console.error("bridge next: outbox row still has the portfolio link placeholder", manualRow.id);
      await db
        .update(imessageOutbox)
        .set({ status: "failed", error: "Text still contained the portfolio link placeholder; not sent." })
        .where(eq(imessageOutbox.id, manualRow.id));
      return NextResponse.json({ job: null });
    }
    if (manualRow) {
      // Files a quick action carries. The bridge downloads each one from this
      // server (never from the database directly) one at a time. `i` is the
      // row's own index, so a malformed entry can't shift the others.
      const files = claimedAttachments(manualRow.attachments);
      const origin = new URL(req.url).origin;
      const attachments = files.flatMap((file, index) =>
        typeof file?.name === "string" && file.name
          ? [{ url: `${origin}/api/bridge/v1/attachment?outbox=${manualRow.id}&i=${index}`, name: file.name }]
          : []
      );
      const delays = claimedDelays(manualRow.part_delays_ms, manualRow.parts);
      return NextResponse.json({
        job: {
          id: manualRow.id,
          kind: manualRow.kind === "warmup" ? "warmup" : manualRow.kind === "check" ? "check" : "manual",
          to: manualRow.recipient_phone,
          parts: manualRow.parts,
          ...(delays ? { delays } : {}),
          ...(attachments.length > 0 ? { attachments } : {}),
        },
      });
    }

    const sentToday = await countColdSentToday(line, now);
    const due = coldSendDue(line, sentToday, now, line.id);
    if (!due.due) return NextResponse.json({ job: null });

    // Early stop: a bad day (or texts not arriving) holds the line for today.
    // A health-check failure must never block sending.
    let health: HealthResult | null = null;
    try {
      health = await checkLineHealth(line, now);
    } catch (err) {
      console.error("line health check failed", line.id, err);
    }
    if (health?.hold) return NextResponse.json({ job: null });

    // Reserve the pacing slot BEFORE picking a lead, atomically: the bridge
    // polls every 3 s without waiting for the last poll, and picking a lead
    // can take longer than that (eligibility + template choice). Setting the
    // gap only after the claim let overlapping polls each see the line as due
    // and claim a text (4 in 8 s on 2026-12-16). Only the poll whose
    // conditional update wins may claim; the gap starts now, so a failed send
    // still waits it out.
    const reserved = await db
      .update(imessageLines)
      .set({ nextSendAt: new Date(now.getTime() + coldGapMs(line, now)) })
      .where(
        and(
          eq(imessageLines.id, line.id),
          or(isNull(imessageLines.nextSendAt), lte(imessageLines.nextSendAt, now))
        )
      )
      .returning({ id: imessageLines.id });
    if (reserved.length === 0) return NextResponse.json({ job: null });

    const claim = await claimNextCold(line);
    if (!claim) {
      // Nothing to send: give the slot back so the next poll can try again.
      await db
        .update(imessageLines)
        .set({ nextSendAt: line.nextSendAt })
        .where(eq(imessageLines.id, line.id));
      return NextResponse.json({ job: null });
    }

    // `kind` lets the bridge run its Messages-history check on cold texts.
    // `delays` are the template's typing-speed pauses between its texts.
    const delays = claimedDelays(claim.delays, claim.parts);
    return NextResponse.json({
      job: { id: claim.id, kind: "auto_cold", to: claim.to, parts: claim.parts, ...(delays ? { delays } : {}) },
    });
  } catch (error) {
    console.error("bridge next failed", error);
    return NextResponse.json({ error: "next failed" }, { status: 500 });
  }
}
