import { and, asc, eq, gt, lte } from "drizzle-orm";
import { db } from "@/db";
import {
  agents,
  imessageLines,
  imessageMessages,
  markets,
  replyRuns,
  type AgentRelationshipStatus,
} from "@/db/schema";
import { setAgentRelationshipStatus } from "@/lib/agentIdentity";
import type { ReplyRead } from "./intents";
import type { RenderedCandidate, RenderedReplyStep } from "./types";

/**
 * Step 7's sender: moves due `scheduled` reply runs into the outbox / email
 * path. Runs from the bridge's own poll (api/bridge/v1/next) and the five
 * minute imessage-lines cron, so a reply goes out within a poll of its
 * scheduled time even without a browser open.
 *
 * Before anything goes out it re-checks the run is still scheduled, the
 * market is still live/approve, the agent hasn't been marked declined, and no
 * newer inbound arrived (which cancels the stale run instead of answering the
 * wrong message).
 */

export interface DispatchResult {
  checked: number;
  sent: number;
  cancelled: number;
  failed: number;
}

function parseCandidates(value: unknown): RenderedCandidate[] {
  if (Array.isArray(value)) return value as RenderedCandidate[];
  if (typeof value === "string") {
    try {
      const parsed: unknown = JSON.parse(value);
      return Array.isArray(parsed) ? (parsed as RenderedCandidate[]) : [];
    } catch {
      return [];
    }
  }
  return [];
}

function emailFromRead(value: unknown): string | null {
  const read = (typeof value === "string" ? safeJson(value) : value) as Partial<ReplyRead> | null;
  return typeof read?.email === "string" && read.email.includes("@") ? read.email : null;
}

function safeJson(value: string): unknown {
  try {
    return JSON.parse(value);
  } catch {
    return null;
  }
}

function stepText(step: RenderedReplyStep): string {
  switch (step.type) {
    case "text":
      return step.text;
    case "email":
      return `Email: ${step.subject}`;
    case "set_status":
      return `Status: ${step.relationshipStatus}`;
  }
}

export async function dispatchDueRuns(now: Date = new Date(), limit = 10): Promise<DispatchResult> {
  const result: DispatchResult = { checked: 0, sent: 0, cancelled: 0, failed: 0 };
  const due = await db
    .select({ id: replyRuns.id })
    .from(replyRuns)
    .where(and(eq(replyRuns.status, "scheduled"), lte(replyRuns.scheduledFor, now)))
    .orderBy(asc(replyRuns.scheduledFor))
    .limit(Math.max(1, Math.min(50, limit)));

  for (const dueRow of due) {
    const [run] = await db.select().from(replyRuns).where(eq(replyRuns.id, dueRow.id));
    if (!run || run.status !== "scheduled") continue;
    result.checked++;

    const cancel = async (reason: string) => {
      await db
        .update(replyRuns)
        .set({ status: "cancelled", flagReason: reason, decidedAt: new Date() })
        .where(and(eq(replyRuns.id, run.id), eq(replyRuns.status, "scheduled")));
      result.cancelled++;
    };

    if (!run.lineId || !run.agentId) {
      await cancel("The line or agent is gone.");
      continue;
    }

    const [line] = await db.select().from(imessageLines).where(eq(imessageLines.id, run.lineId));
    if (!line) {
      await cancel("The line is gone.");
      continue;
    }

    const [market] = line.marketKey
      ? await db
          .select({ mode: markets.autoReplyMode })
          .from(markets)
          .where(eq(markets.key, line.marketKey))
      : [];
    if (!market || (market.mode !== "live" && market.mode !== "approve")) {
      await cancel("Auto replies are no longer on for this market.");
      continue;
    }

    const [agent] = await db
      .select({ relationshipStatus: agents.relationshipStatus, email: agents.email })
      .from(agents)
      .where(eq(agents.id, run.agentId));
    if (!agent) {
      await cancel("The agent is gone.");
      continue;
    }
    if (agent.relationshipStatus === "declined" || agent.relationshipStatus === "ignored") {
      await cancel("The agent is marked do-not-contact.");
      continue;
    }

    const [anchor] = run.messageId
      ? await db
          .select({ sentAt: imessageMessages.sentAt })
          .from(imessageMessages)
          .where(eq(imessageMessages.id, run.messageId))
      : [];
    const anchorAt = anchor?.sentAt ?? run.createdAt;
    const [newer] = await db
      .select({ id: imessageMessages.id })
      .from(imessageMessages)
      .where(
        and(
          eq(imessageMessages.lineId, run.lineId),
          eq(imessageMessages.handle, run.handle),
          eq(imessageMessages.direction, "in"),
          gt(imessageMessages.sentAt, anchorAt)
        )
      )
      .limit(1);
    if (newer) {
      await cancel("The agent texted again before this reply went out.");
      continue;
    }

    const candidates = parseCandidates(run.candidates);
    const chosen = run.chosenIndex == null ? null : candidates[run.chosenIndex] ?? null;
    if (!chosen || chosen.steps.length === 0) {
      await db
        .update(replyRuns)
        .set({ status: "failed", flagReason: "No rendered candidate to send.", decidedAt: new Date() })
        .where(eq(replyRuns.id, run.id));
      result.failed++;
      continue;
    }

    const outboxIds: string[] = [];
    let stopped = false;
    let failure: string | null = null;

    try {
      for (const step of chosen.steps) {
        // Re-check the run before each step: a new inbound (or Lukas dismissing
        // it) must stop the rest of the sequence.
        const [fresh] = await db
          .select({ status: replyRuns.status })
          .from(replyRuns)
          .where(eq(replyRuns.id, run.id));
        if (!fresh || fresh.status !== "scheduled") {
          stopped = true;
          break;
        }

        if (step.type === "set_status") {
          await setAgentRelationshipStatus(run.agentId, step.relationshipStatus as AgentRelationshipStatus);
          continue;
        }

        const { sendThreadQuickAction } = await import("@/lib/inboxActions");
        const sent = await sendThreadQuickAction(run.lineId, run.handle, step.presetId, {
          email: step.type === "email" ? emailFromRead(run.read) ?? agent.email ?? undefined : undefined,
          variantId: step.variantId,
          text: step.type === "text" ? step.text : undefined,
        });
        if (sent.outboxId) outboxIds.push(sent.outboxId);
      }

      if (!stopped) {
        // A new inbound can land while the last step is going out. Don't
        // overwrite that cancellation with "sent".
        const [fresh] = await db
          .select({ status: replyRuns.status })
          .from(replyRuns)
          .where(eq(replyRuns.id, run.id));
        if (!fresh || fresh.status !== "scheduled") stopped = true;
      }
      if (stopped) {
        // The run was cancelled/dismissed mid-sequence; leave that status.
        continue;
      }

      await db
        .update(replyRuns)
        .set({ status: "sent", outboxIds, decidedAt: new Date(), flagReason: null })
        .where(eq(replyRuns.id, run.id));
      result.sent++;
    } catch (err) {
      failure = err instanceof Error ? err.message : String(err);
      await db
        .update(replyRuns)
        .set({
          status: "failed",
          outboxIds,
          flagReason: `Send failed: ${failure}`,
          decidedAt: new Date(),
        })
        .where(eq(replyRuns.id, run.id));
      result.failed++;
      console.error("autoReply dispatch failed", run.id, stepText(chosen.steps[0]), err);
    }
  }

  return result;
}
