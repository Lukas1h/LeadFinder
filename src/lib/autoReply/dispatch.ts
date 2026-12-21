import { and, asc, eq, gt, lte } from "drizzle-orm";
import { db } from "@/db";
import {
  agents,
  imessageLines,
  imessageMessages,
  imessageOutbox,
  markets,
  replyRuns,
  type AgentRelationshipStatus,
} from "@/db/schema";
import { setAgentRelationshipStatus } from "@/lib/agentIdentity";
import { PORTFOLIO_LINK_PLACEHOLDER } from "@/lib/messageTemplate";
import { notifyAutoReplyGoingOut } from "@/lib/push";
import { INTERRUPTED_REPLY_FLAG, markThreadSeenThrough } from "@/lib/imessageInbox";
import type { ReplyRead } from "./intents";
import { scheduleWait, type SendWindow } from "./modes";
import { newerInboundAfter, nextSegment } from "./steps";
import { warmIfStillCold } from "./stop";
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
 * wrong message). A step rendered since 2026-12-09 carries its frozen preset
 * name/channel/files and is sent entirely from that snapshot; older stored
 * runs have none of those fields and fall back to resolving the preset by id.
 * A candidate's `wait` steps split it into segments: the run
 * sends up to the wait, parks itself (cursor past the wait, scheduledFor now +
 * the wait, clamped to the line's window), and the next pass repeats every
 * check before resuming at the cursor. The first segment going out pushes one
 * "Auto-reply sending" notice; later segments and cancelled/failed runs do not.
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
    case "wait":
      return `Wait: ${step.minutes} min`;
  }
}

/** The first message a segment sends, for the "Auto-reply sending" push. */
function firstMessagePreview(steps: RenderedReplyStep[]): string {
  for (const step of steps) {
    if (step.type === "text" && step.text) return step.text.replace(/\s+/g, " ").slice(0, 120);
    if (step.type === "email") return `Email: ${step.subject}`.trim();
  }
  return "A reply is going out.";
}

/** The inbox deep link for a thread — same URL the trigger uses. */
function inboxUrl(lineId: string, handle: string): string {
  return `/inbox?line=${encodeURIComponent(lineId)}&h=${encodeURIComponent(handle)}`;
}

/**
 * The exact messages of a rendered text step. Reply runs recorded before
 * multi-message templates (2026-12-09) carry only `text` (body and second
 * message joined by a blank line); split that so an old run still sends the
 * same two texts instead of one.
 */
function stepParts(step: Extract<RenderedReplyStep, { type: "text" }>): string[] {
  const parts = (step as { parts?: unknown }).parts;
  if (Array.isArray(parts)) {
    const clean = parts.filter((part): part is string => typeof part === "string" && !!part.trim());
    if (clean.length > 0) return clean;
  }
  return step.text
    .split(/\n{2,}/)
    .map((part) => part.trim())
    .filter(Boolean);
}

/**
 * Stops everything this run queued after it was cancelled (a row can be
 * inserted in the moment between the run's status check and an inbound text
 * cancelling it). Only `pending` rows: a `sending` one is already on the
 * bridge.
 */
async function cancelPendingRunRows(runId: string): Promise<void> {
  await db
    .update(imessageOutbox)
    .set({ status: "cancelled", error: INTERRUPTED_REPLY_FLAG })
    .where(and(eq(imessageOutbox.replyRunId, runId), eq(imessageOutbox.status, "pending")));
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
    // Claim the run before sending anything: the bridge poll and the cron
    // dispatch concurrently, and two passes once both sent the same first
    // step. The conditional update only lands for one caller (the lease
    // pushes scheduled_for out of the due window); parking at a wait or
    // finishing overwrites it. A crashed pass's lease simply expires.
    const claimed = await db
      .update(replyRuns)
      .set({ scheduledFor: new Date(now.getTime() + 2 * 60_000) })
      .where(
        and(
          eq(replyRuns.id, run.id),
          eq(replyRuns.status, "scheduled"),
          eq(replyRuns.nextStep, run.nextStep),
          lte(replyRuns.scheduledFor, now)
        )
      )
      .returning({ id: replyRuns.id });
    if (claimed.length === 0) continue;
    result.checked++;

    const cancel = async (reason: string, options: { warm?: boolean } = {}) => {
      await db
        .update(replyRuns)
        .set({ status: "cancelled", flagReason: reason, decidedAt: new Date() })
        .where(and(eq(replyRuns.id, run.id), eq(replyRuns.status, "scheduled")));
      // A cancelled run must not leave a text in the bridge's queue.
      try {
        await cancelPendingRunRows(run.id);
      } catch (cleanupError) {
        console.error("autoReply dispatch: cancelling queued parts failed", run.id, cleanupError);
      }
      if (options.warm && run.agentId) {
        // The flow never set a status (nothing went out): the plain
        // reply-means-warm rule applies, unless the agent isn't cold any more.
        await warmIfStillCold(run.agentId);
      }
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
      .select({ name: agents.name, relationshipStatus: agents.relationshipStatus, email: agents.email })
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

    const window: SendWindow = {
      sendDays: line.sendDays,
      sendStartMinute: line.sendStartMinute,
      sendEndMinute: line.sendEndMinute,
      timeZone: line.timeZone,
    };

    const [anchor] = run.messageId
      ? await db
          .select({ sentAt: imessageMessages.sentAt })
          .from(imessageMessages)
          .where(eq(imessageMessages.id, run.messageId))
      : [];
    const anchorAt = anchor?.sentAt ?? run.createdAt;
    const [newer] = await db
      .select({ sentAt: imessageMessages.sentAt })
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
    // Also checked on every resumed pass, so a text that lands during a wait
    // cancels the half-sent flow instead of answering the wrong message.
    if (newerInboundAfter(anchorAt, newer?.sentAt)) {
      await cancel("The agent texted again before this reply went out.", { warm: true });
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
      // A failed run never set a status by design: the reply still means warm
      // (only while the agent is still cold/ignored).
      try {
        await warmIfStillCold(run.agentId);
      } catch (warmError) {
        console.error("autoReply dispatch: fallback warm failed", run.id, warmError);
      }
      continue;
    }

    // Everything before the next wait runs now; the wait parks the rest.
    const segment = nextSegment(chosen.steps, run.nextStep);
    const outboxIds: string[] = [...run.outboxIds];
    let stopped = false;
    let failure: string | null = null;
    let sentMessages = 0;

    try {
      for (const step of segment.steps) {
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
        // Created on send: a text step rendered before the agent had a
        // portfolio page carries the placeholder sentinel in its parts.
        // Make (or fetch) the page now and swap the real URL in. A frozen
        // email body's sentinel is swapped by the frozen email sender.
        let textParts: string[] | undefined;
        let textDisplay: string | undefined;
        if (step.type === "text") {
          textParts = stepParts(step);
          textDisplay = step.text;
          if (textParts.some((part) => part.includes(PORTFOLIO_LINK_PLACEHOLDER))) {
            const { ensurePortfolioLinkForAgent } = await import("@/app/portfolio-links/actions");
            const ensured = await ensurePortfolioLinkForAgent(run.agentId);
            if ("error" in ensured) throw new Error(ensured.error);
            textParts = textParts.map((part) => part.split(PORTFOLIO_LINK_PLACEHOLDER).join(ensured.url));
            textDisplay = textDisplay.split(PORTFOLIO_LINK_PLACEHOLDER).join(ensured.url);
          }
        }
        // Runs rendered since 2026-12-09 carry the preset name/channel/files,
        // so this send uses exactly that snapshot and never resolves the
        // preset or variant again. Older stored runs have none of it and keep
        // the resolve-by-id path below.
        const frozen =
          typeof step.presetName === "string" && Array.isArray(step.attachments)
            ? {
                presetId: step.presetId,
                variantId: step.variantId ?? null,
                presetName: step.presetName,
                channel: step.type === "text" ? ("sms" as const) : ("email" as const),
                presetType: step.presetType,
                recipientName: step.recipientName,
                attachments: step.attachments,
                inlinePhotos: step.type === "email" ? step.inlinePhotos : undefined,
                subject: step.type === "email" ? step.frozenSubject ?? step.subject : undefined,
                body: step.type === "email" ? step.frozenBody ?? step.body : undefined,
                to: step.type === "email" ? step.to : undefined,
                partPicks: "partPicks" in step ? step.partPicks ?? null : null,
              }
            : undefined;
        const sent = await sendThreadQuickAction(run.lineId, run.handle, step.presetId, {
          email: step.type === "email" ? emailFromRead(run.read) ?? agent.email ?? undefined : undefined,
          variantId: step.variantId,
          text: textDisplay,
          // A text step's exact rendered, link-split messages go out as one
          // outbox row's parts; replyRunId lets ingest cancel the rest if the
          // agent texts while they're going out.
          parts: textParts,
          replyRunId: run.id,
          frozen,
        });
        if (sent.outboxId) outboxIds.push(sent.outboxId);
        sentMessages++;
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
        // The run was cancelled/dismissed mid-sequence; leave that status and
        // stop anything this pass queued in the meantime.
        try {
          await cancelPendingRunRows(run.id);
        } catch (cleanupError) {
          console.error("autoReply dispatch: cancelling queued parts failed", run.id, cleanupError);
        }
        continue;
      }

      // First segment only (the cursor was 0 at the top of this pass), and
      // only when it actually sent a message: one "Auto-reply sending" push.
      // It fires whether the segment parks at a wait or finishes the flow;
      // later segments, failures and cancellations stay silent. A push
      // failure must never fail a send that already happened.
      if (run.nextStep === 0 && sentMessages > 0) {
        try {
          await notifyAutoReplyGoingOut({
            agentName: agent.name || run.handle,
            preview: firstMessagePreview(segment.steps),
            url: inboxUrl(run.lineId, run.handle),
          });
        } catch (pushError) {
          console.error("autoReply dispatch: going-out push failed", run.id, pushError);
        }
      }

      if (segment.wait) {
        // Park the run until the wait is up. The cursor points past the wait,
        // so the next pass re-checks the inbox and resumes at the next step.
        const scheduledFor = scheduleWait(now, segment.wait.minutes, window);
        await db
          .update(replyRuns)
          .set({
            status: "scheduled",
            scheduledFor,
            nextStep: segment.wait.nextStep,
            outboxIds,
            flagReason: null,
          })
          .where(and(eq(replyRuns.id, run.id), eq(replyRuns.status, "scheduled")));
        continue;
      }

      await db
        .update(replyRuns)
        .set({
          status: "sent",
          nextStep: chosen.steps.length,
          outboxIds,
          decidedAt: new Date(),
          flagReason: null,
        })
        .where(eq(replyRuns.id, run.id));
      result.sent++;
      // Needs attention: a live/approved reply that went out handled the
      // burst, so its inbound messages are seen (no dot, no push). Approve
      // mode marks them at approval too; this covers resumed flows and the
      // case where the agent texted between approval and dispatch. The text is
      // already sent — bookkeeping must never mark the run failed.
      try {
        if (run.lineId) await markThreadSeenThrough(run.lineId, run.handle, anchorAt);
        // Sent with no set_status step: fall back to the plain reply-means-warm
        // rule (only if the agent is still cold/ignored).
        if (!chosen.steps.some((step) => step.type === "set_status")) {
          await warmIfStillCold(run.agentId);
        }
      } catch (bookkeepingError) {
        console.error("autoReply dispatch: post-send bookkeeping failed", run.id, bookkeepingError);
      }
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
      // A failed flow never set a status by design; the reply still means warm.
      try {
        await warmIfStillCold(run.agentId);
      } catch (warmError) {
        console.error("autoReply dispatch: fallback warm failed", run.id, warmError);
      }
      console.error("autoReply dispatch failed", run.id, stepText(segment.steps[0] ?? chosen.steps[0]), err);
    }
  }

  return result;
}
