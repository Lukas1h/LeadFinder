import { NextResponse } from "next/server";
import { and, desc, eq, isNull, or } from "drizzle-orm";
import { db } from "@/db";
import { imessageFiles, imessageLines, imessageOutbox } from "@/db/schema";
import { recordPortfolioLinkText, recordQuickActionText } from "@/app/messaging/replyActions";
import { requireBridgeLine } from "@/lib/autoOutreach/bridgeAuth";
import { recordColdFailed, recordColdSent } from "@/lib/autoOutreach/record";

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * "not delivered (code N)" is the bridge's word for a recipient Messages
 * couldn't reach over iMessage — usually an Android phone, a normal miss. Any
 * other failure (script error, wrong account, bridge timeout) means the Mac
 * itself is in trouble.
 */
function isRecipientMiss(error: string | null): boolean {
  return !!error && error.startsWith("not delivered");
}

/**
 * Stops the line until Lukas clears it: 3 failed cold texts in a row where
 * any is a Mac-side failure, or 8 recipient misses in a row (that many
 * non-iMessage numbers in a row looks like Apple blocking the account).
 */
async function pauseAfterConsecutiveFailures(lineId: string): Promise<void> {
  const recent = await db
    .select({ status: imessageOutbox.status, error: imessageOutbox.error })
    .from(imessageOutbox)
    .where(and(eq(imessageOutbox.lineId, lineId), eq(imessageOutbox.kind, "auto_cold")))
    .orderBy(desc(imessageOutbox.createdAt))
    .limit(20);

  const streak = [];
  for (const row of recent) {
    // A skip for an existing Messages conversation is the safety check doing
    // its job, not a failure; it neither counts nor breaks a streak.
    if (row.error?.includes("already in Messages history")) continue;
    if (row.status !== "failed") break;
    streak.push(row);
  }
  const macFailures = streak.slice(0, 3).filter((row) => !isRecipientMiss(row.error)).length;
  let reason: string | null = null;
  // Sent as the wrong number or Apple ID: stop at once, one is too many.
  if (streak[0] && /wrong number|wrong Apple ID|account check failed/i.test(streak[0].error ?? "")) {
    reason = `Stopped: ${streak[0].error} — check Messages settings on the Mac`;
  } else if (streak.length >= 3 && macFailures > 0) reason = `${Math.min(streak.length, 3)} sends failed in a row (${streak[0].error})`;
  else if (streak.length >= 8) reason = "8 cold texts in a row didn't deliver — check the Apple ID isn't blocked";
  if (!reason) return;

  await db
    .update(imessageLines)
    .set({ pausedReason: reason })
    .where(and(eq(imessageLines.id, lineId), isNull(imessageLines.pausedReason)));
}

/**
 * The bridge reporting how a claimed row went. The status transition is a
 * single conditional UPDATE (`sending` → `sent`/`failed`), so a retried or
 * duplicated result can't book the same send twice. Auto_cold rows do the cold
 * bookkeeping; a manual row with an `after_send` (a quick action sent from the
 * inbox) records that quick action on the same transition. A plain manual text
 * just gets its status.
 */
export async function POST(req: Request) {
  const auth = await requireBridgeLine(req);
  if (auth instanceof Response) return auth;
  const line = auth;

  const body = (await req.json().catch(() => null)) as {
    id?: unknown;
    ok?: unknown;
    error?: unknown;
    guids?: unknown;
  } | null;

  const id = typeof body?.id === "string" ? body.id : "";
  if (!UUID_RE.test(id)) return NextResponse.json({ error: "id required" }, { status: 400 });

  const ok = body?.ok === true;
  const error = typeof body?.error === "string" && body.error.trim() ? body.error.trim() : "bridge reported failure";
  const now = new Date();

  try {
    const [row] = await db
      .update(imessageOutbox)
      .set({
        status: ok ? "sent" : "failed",
        sentAt: ok ? now : null,
        error: ok ? null : error,
      })
      .where(
        and(
          eq(imessageOutbox.id, id),
          eq(imessageOutbox.lineId, line.id),
          // Only a row this bridge was actually handed can be resolved — or one
          // the 10-minute sweep gave up on while the Mac was offline (in a
          // backpack, off the hotspot): its late "sent" is the truth, and the
          // text must still be recorded.
          or(
            eq(imessageOutbox.status, "sending"),
            and(eq(imessageOutbox.status, "failed"), eq(imessageOutbox.error, "bridge timeout"))
          )
        )
      )
      .returning();

    if (!row) {
      const [existing] = await db
        .select({ status: imessageOutbox.status })
        .from(imessageOutbox)
        .where(and(eq(imessageOutbox.id, id), eq(imessageOutbox.lineId, line.id)));
      if (!existing) return NextResponse.json({ error: "not found" }, { status: 404 });
      // Already resolved (a retry, or the 10-minute sweep got there first).
      return NextResponse.json({ ok: true, duplicate: true, status: existing.status });
    }

    if (row.kind === "auto_cold") {
      try {
        if (ok) {
          await recordColdSent(row);
        } else {
          await recordColdFailed(row, error);
          await pauseAfterConsecutiveFailures(line.id);
        }
      } catch (bookkeepingError) {
        // Put an unbooked "sent" back so a bridge retry can finish the job.
        // recordColdSent is idempotent through imessage_outbox.message_send_id.
        if (ok) {
          await db
            .update(imessageOutbox)
            .set({ status: "sending", sentAt: null })
            .where(and(eq(imessageOutbox.id, row.id), eq(imessageOutbox.status, "sent")));
        }
        throw bookkeepingError;
      }
    } else if (row.kind === "manual" && ok && row.afterSend) {
      // Only a real transition reaches here (the conditional UPDATE above),
      // so a retried/duplicated result can't record the quick action twice.
      // A bookkeeping failure must not turn a sent text into a failure: the
      // message already went out and the row is already "sent".
      try {
        if (row.afterSend.type === "quick_action_text") {
          const result = await recordQuickActionText(
            row.afterSend.sendId,
            row.afterSend.presetId,
            row.afterSend.variantId,
            true
          );
          if (result.error) console.error("bridge result: quick action text not recorded", row.id, result.error);
        } else if (row.afterSend.type === "portfolio_link") {
          const result = await recordPortfolioLinkText(row.afterSend.agentId, row.afterSend.url, true);
          if (result.error) console.error("bridge result: portfolio link text not recorded", row.id, result.error);
        }
      } catch (bookkeepingError) {
        console.error("bridge result: quick action bookkeeping failed", row.id, bookkeepingError);
      }
    }

    // Files uploaded from the iPhone are single-use: the bridge has fetched
    // them (or the row failed for good), so don't keep their bytes in Neon.
    if (row.kind === "manual" && row.attachments?.some((file) => file.fileId)) {
      try {
        await db.delete(imessageFiles).where(eq(imessageFiles.outboxId, row.id));
      } catch (cleanupError) {
        console.error("bridge result: attachment cleanup failed", row.id, cleanupError);
      }
    }

    return NextResponse.json({ ok: true });
  } catch (err) {
    console.error("bridge result failed", err);
    return NextResponse.json({ error: "result failed" }, { status: 500 });
  }
}
