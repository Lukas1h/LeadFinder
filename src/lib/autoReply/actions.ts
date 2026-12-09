"use server";

import { and, eq, inArray } from "drizzle-orm";
import { revalidatePath } from "next/cache";
import { db } from "@/db";
import { imessageLines, imessageMessages, imessageOutbox, markets, replyRuns } from "@/db/schema";
import { markThreadSeenThrough } from "@/lib/imessageInbox";
import { scheduleLive } from "./modes";
import { warmIfStillCold } from "./stop";

/**
 * The one-tap actions for an `approve`-mode run. Kept as server functions so
 * the web inbox (and any future iPhone screen) can call them directly.
 */

export async function approveRun(runId: string): Promise<{ error?: string }> {
  const [run] = await db.select().from(replyRuns).where(eq(replyRuns.id, runId));
  if (!run) return { error: "That reply is gone." };
  if (run.status !== "awaiting_approval") return { error: "That reply isn't waiting for approval." };
  if (!run.lineId) return { error: "That reply has no line to send from." };

  const [line] = await db.select().from(imessageLines).where(eq(imessageLines.id, run.lineId));
  if (!line) return { error: "That line is gone." };
  const [market] = line.marketKey
    ? await db.select({ mode: markets.autoReplyMode }).from(markets).where(eq(markets.key, line.marketKey))
    : [];
  if (!market || (market.mode !== "approve" && market.mode !== "live")) {
    return { error: "Auto replies are off for this market." };
  }

  const scheduledFor = scheduleLive(new Date(), {
    sendDays: line.sendDays,
    sendStartMinute: line.sendStartMinute,
    sendEndMinute: line.sendEndMinute,
    timeZone: line.timeZone,
  });
  const approved = await db
    .update(replyRuns)
    .set({ status: "scheduled", scheduledFor, nextStep: 0, decidedAt: new Date() })
    .where(and(eq(replyRuns.id, run.id), eq(replyRuns.status, "awaiting_approval")))
    .returning({ id: replyRuns.id });

  if (approved.length > 0) {
    // Needs attention: Lukas made the call, so the burst no longer needs a
    // dot. (Dispatch marks it seen again when the reply actually goes out,
    // in case the agent texts in between.) The run is already approved:
    // bookkeeping must not fail the action.
    try {
      const [anchor] = run.messageId
        ? await db
            .select({ sentAt: imessageMessages.sentAt })
            .from(imessageMessages)
            .where(eq(imessageMessages.id, run.messageId))
        : [];
      await markThreadSeenThrough(run.lineId, run.handle, anchor?.sentAt ?? run.createdAt);
    } catch (err) {
      console.error("approveRun: marking the thread seen failed", run.id, err);
    }
  }

  revalidatePath("/inbox");
  return {};
}

/** Dismiss a reply that's awaiting approval, queued, or flagged. Nothing that was already sent is touched. */
export async function dismissRun(runId: string): Promise<{ error?: string }> {
  const [run] = await db
    .select({ id: replyRuns.id, agentId: replyRuns.agentId })
    .from(replyRuns)
    .where(eq(replyRuns.id, runId));
  if (!run) return { error: "That reply is gone." };
  const dismissed = await db
    .update(replyRuns)
    .set({ status: "cancelled", decidedAt: new Date() })
    .where(
      and(
        eq(replyRuns.id, run.id),
        inArray(replyRuns.status, ["awaiting_approval", "scheduled", "flagged"])
      )
    )
    .returning({ id: replyRuns.id });
  if (dismissed.length > 0) {
    // A dismissed run must not leave a text in the bridge's queue (a row
    // already sending is the bridge's to finish or interrupt; only pending
    // rows are ours). Nothing already sent is touched.
    try {
      await db
        .update(imessageOutbox)
        .set({ status: "cancelled", error: "Cancelled: Lukas dismissed the reply." })
        .where(and(eq(imessageOutbox.replyRunId, run.id), eq(imessageOutbox.status, "pending")));
    } catch (err) {
      console.error("dismissRun: cancelling queued parts failed", run.id, err);
    }
    if (run.agentId) {
      // The flow ended without a set_status step: plain reply-means-warm, only
      // while the agent is still cold/ignored. Never fail the dismissal for it.
      try {
        await warmIfStillCold(run.agentId);
      } catch (err) {
        console.error("dismissRun: fallback warm failed", run.id, err);
      }
    }
  }
  revalidatePath("/inbox");
  return {};
}
