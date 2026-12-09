"use server";

import { and, eq, inArray } from "drizzle-orm";
import { revalidatePath } from "next/cache";
import { db } from "@/db";
import { agents, imessageLines, imessageMessages, imessageOutbox, markets, replyRuns } from "@/db/schema";
import { markThreadSeenThrough } from "@/lib/imessageInbox";
import { notifyAutoReplyScheduled } from "@/lib/push";
import { scheduleLive } from "./modes";
import { warmIfStillCold } from "./stop";
import type { RenderedCandidate } from "./types";

/**
 * The one-tap actions for an `approve`-mode run. Kept as server functions so
 * the web inbox (and any future iPhone screen) can call them directly.
 */

/** The approved reply's first line, for the "Auto-reply scheduled" push. */
function chosenPreview(candidates: unknown[], chosenIndex: number | null): string {
  if (chosenIndex == null) return "A reply is ready.";
  const chosen = (candidates as RenderedCandidate[])[chosenIndex];
  for (const step of chosen?.steps ?? []) {
    if (step.type === "text" && step.text) return step.text.replace(/\s+/g, " ").slice(0, 120);
    if (step.type === "email") return `Email: ${step.subject}`.trim();
  }
  return "A reply is ready.";
}

/** The inbox deep link for a thread — same URL the trigger uses. */
function inboxUrl(lineId: string, handle: string): string {
  return `/inbox?line=${encodeURIComponent(lineId)}&h=${encodeURIComponent(handle)}`;
}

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
    // Same notice as a live run: approving queues it 1-4 minutes out, and the
    // push lands now so the thread is easy to open (and cancel) from the lock
    // screen. A push failure must never fail the approval.
    try {
      const [agent] = run.agentId
        ? await db.select({ name: agents.name }).from(agents).where(eq(agents.id, run.agentId))
        : [];
      await notifyAutoReplyScheduled({
        agentName: agent?.name || run.handle,
        preview: chosenPreview(run.candidates, run.chosenIndex),
        url: inboxUrl(run.lineId, run.handle),
        scheduledFor,
      });
    } catch (pushError) {
      console.error("approveRun: scheduled push failed", run.id, pushError);
    }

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
