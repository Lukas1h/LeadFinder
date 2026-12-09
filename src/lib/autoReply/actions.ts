"use server";

import { and, eq, inArray } from "drizzle-orm";
import { revalidatePath } from "next/cache";
import { db } from "@/db";
import { imessageLines, markets, replyRuns } from "@/db/schema";
import { scheduleLive } from "./modes";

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
  await db
    .update(replyRuns)
    .set({ status: "scheduled", scheduledFor, nextStep: 0, decidedAt: new Date() })
    .where(and(eq(replyRuns.id, run.id), eq(replyRuns.status, "awaiting_approval")));

  revalidatePath("/inbox");
  return {};
}

/** Dismiss a reply that's awaiting approval, queued, or flagged. Nothing that was already sent is touched. */
export async function dismissRun(runId: string): Promise<{ error?: string }> {
  const [run] = await db.select({ id: replyRuns.id }).from(replyRuns).where(eq(replyRuns.id, runId));
  if (!run) return { error: "That reply is gone." };
  await db
    .update(replyRuns)
    .set({ status: "cancelled", decidedAt: new Date() })
    .where(
      and(
        eq(replyRuns.id, run.id),
        inArray(replyRuns.status, ["awaiting_approval", "scheduled", "flagged"])
      )
    );
  revalidatePath("/inbox");
  return {};
}
