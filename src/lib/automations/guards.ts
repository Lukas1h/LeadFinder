import { and, eq, gt, gte, isNull, notInArray, or } from "drizzle-orm";
import type { AutomationRun, ImessageLine } from "@/db/schema";
import { inSendWindow, moveIntoWindow, scheduleLive, type SendWindow } from "@/lib/autoReply/modes";
import { isLukasPhone } from "@/lib/lukasPhones";
import { randomGapMs, type PacingLine } from "@/lib/autoOutreach/pacing";

/**
 * Send-time checks for automation runs — all in code so a spec can never skip
 * them, and split so the decision logic is pure and testable without a DB.
 *
 * The database half (checkSend) only gathers a small snapshot: the automation's
 * current mode, the agent's status, the line's window, and whether anything
 * happened in the conversation since the run started. evaluateSendGuards is the
 * single decision point over that snapshot.
 */

export type SendWindowLine = Pick<
  ImessageLine,
  "sendDays" | "sendStartMinute" | "sendEndMinute" | "timeZone"
>;

/** The line's send window in the shape lib/autoReply/modes.ts uses. */
export function sendWindowForLine(line: SendWindowLine): SendWindow {
  return {
    sendDays: line.sendDays,
    sendStartMinute: line.sendStartMinute,
    sendEndMinute: line.sendEndMinute,
    timeZone: line.timeZone,
  };
}

/**
 * When a run that is outside the window may try again: the start of the next
 * allowed window. Null when the line has no send days at all (nothing to wait
 * for; the caller should treat it as a configuration error).
 */
export function nextWindowStart(now: Date, window: SendWindow): Date | null {
  if (window.sendDays.length === 0) return null;
  if (inSendWindow(now, window)) return now;
  const next = moveIntoWindow(now, window);
  return next.getTime() > now.getTime() ? next : null;
}

/** A wait node's scheduled time: now + ms, clamped into the line's window. */
export function scheduleForWait(now: Date, ms: number, line: SendWindowLine | null): Date {
  const at = new Date(now.getTime() + Math.max(0, ms));
  return line ? moveIntoWindow(at, sendWindowForLine(line)) : at;
}

/** A live send's scheduled time: now + 1–4 min random, clamped into the window. */
export function scheduleForSend(
  now: Date,
  line: SendWindowLine,
  random: () => number = Math.random
): Date {
  return scheduleLive(now, sendWindowForLine(line), random);
}

/**
 * Batch staggering: the first live send gets the normal 1–4 min delay; each
 * later send in the same batch is spaced by a random gap between the line's
 * min/max gap seconds, then clamped into the line's window. `previous` is the
 * last time this line was given a send in this pass.
 */
export function nextLiveSendAt(
  now: Date,
  line: SendWindowLine & { minGapSeconds: number; maxGapSeconds: number },
  previous: Date | null,
  random: () => number = Math.random
): Date {
  const window = sendWindowForLine(line);
  if (!previous) return scheduleLive(now, window, random);
  // randomGapMs only reads the two gap columns; the rest of PacingLine is unused here.
  const gap = randomGapMs(line as unknown as PacingLine, random);
  return moveIntoWindow(new Date(previous.getTime() + gap), window);
}

/** One batch's worth of staggered live send times for a single line. */
export function scheduleLiveBatch(
  now: Date,
  line: SendWindowLine & { minGapSeconds: number; maxGapSeconds: number },
  count: number,
  random: () => number = Math.random
): Date[] {
  const out: Date[] = [];
  let previous: Date | null = null;
  for (let i = 0; i < Math.max(0, count); i++) {
    const at = nextLiveSendAt(now, line, previous, random);
    out.push(at);
    previous = at;
  }
  return out;
}

/** The quiet-days floor: a spec may ask for more, never fewer than 3 days. */
export function effectiveQuietDays(quietDays: number): number {
  return Math.max(3, quietDays);
}

/**
 * A source item's dedupe key for a run. `once: agent` collapses every item to
 * the agent; shadow runs get a `shadow:` prefix so turning the automation on
 * re-enrolls the same agents (the shadow rows never block the live key).
 */
export function dedupeKeyFor(
  item: { agentId: string; dedupeKey: string },
  once: "agent" | "item",
  mode: string
): string {
  const base = once === "agent" ? `agent:${item.agentId}` : item.dedupeKey;
  return mode === "shadow" ? `shadow:${base}` : base;
}

export interface GuardLine {
  pausedReason: string | null;
  sendDays: number[];
  sendStartMinute: number;
  sendEndMinute: number;
  timeZone: string;
}

/** Everything evaluateSendGuards needs; checkSend gathers it from the DB. */
export interface GuardInput {
  now: Date;
  /** The automation's current mode. */
  automationMode: string;
  /** The mode stored on the run when it was created. */
  runMode: string;
  runStatus: string;
  agentStatus: string;
  line: GuardLine | null;
  handle: string;
  inboundSinceRun: boolean;
  otherOutboundSinceRun: boolean;
  otherOutboundLast3Days: boolean;
}

export type GuardResult = { ok: true } | { ok: false; reason: string; retryAt?: Date };

/**
 * The pure guard decision. Order matters only for which reason a user sees
 * first; every failed check prevents the send.
 */
export function evaluateSendGuards(input: GuardInput): GuardResult {
  const fail = (reason: string, retryAt?: Date): GuardResult =>
    retryAt ? { ok: false, reason, retryAt } : { ok: false, reason };

  if (input.automationMode !== "approve" && input.automationMode !== "live") {
    return fail("The automation is no longer live or approving.");
  }
  if (input.runMode !== "approve" && input.runMode !== "live") {
    return fail("This run is a shadow record and cannot send.");
  }
  // An approve-mode run only sends after Lukas approved it; approval moves the
  // run to scheduled, so any other status in approve mode is not approved.
  if (input.runMode === "approve" && input.runStatus !== "scheduled") {
    return fail("This run has not been approved.");
  }

  if (isLukasPhone(input.handle)) {
    return fail("That handle is one of Lukas's own numbers.");
  }
  if (input.agentStatus === "declined" || input.agentStatus === "ignored") {
    return fail("The agent is marked do-not-contact.");
  }
  if (input.inboundSinceRun) {
    return fail("The agent replied since this run started.");
  }
  if (input.otherOutboundSinceRun) {
    return fail("Contacted since this run started.");
  }
  if (input.otherOutboundLast3Days) {
    return fail("Another message went out to this agent in the last 3 days.");
  }

  if (!input.line) return fail("The sending line is gone.");
  if (input.line.pausedReason) return fail("The sending line is paused.");
  const window = sendWindowForLine(input.line);
  if (!inSendWindow(input.now, window)) {
    const retryAt = nextWindowStart(input.now, window);
    if (!retryAt) return fail("The sending line has no sending days.");
    return fail("Outside the sending line's window.", retryAt);
  }
  return { ok: true };
}

function ownSendIds(rows: { messageSendId: string | null }[]): string[] {
  return [...new Set(rows.map((row) => row.messageSendId).filter((id): id is string => !!id))];
}

/**
 * Gathers the guard snapshot for one run and decides. Only small indexed
 * columns are read; no message bodies are fetched.
 */
export async function checkSend(run: AutomationRun, now: Date = new Date()): Promise<GuardResult> {
  const { db } = await import("@/db");
  const schema = await import("@/db/schema");

  const [automationRows, agentRows, lineRows, ownOutbox] = await Promise.all([
    db
      .select({ mode: schema.automations.mode })
      .from(schema.automations)
      .where(eq(schema.automations.id, run.automationId))
      .limit(1),
    db
      .select({ relationshipStatus: schema.agents.relationshipStatus })
      .from(schema.agents)
      .where(eq(schema.agents.id, run.agentId))
      .limit(1),
    run.lineId
      ? db
          .select({
            pausedReason: schema.imessageLines.pausedReason,
            sendDays: schema.imessageLines.sendDays,
            sendStartMinute: schema.imessageLines.sendStartMinute,
            sendEndMinute: schema.imessageLines.sendEndMinute,
            timeZone: schema.imessageLines.timeZone,
          })
          .from(schema.imessageLines)
          .where(eq(schema.imessageLines.id, run.lineId))
          .limit(1)
      : Promise.resolve([]),
    db
      .select({ id: schema.imessageOutbox.id, messageSendId: schema.imessageOutbox.messageSendId })
      .from(schema.imessageOutbox)
      .where(eq(schema.imessageOutbox.automationRunId, run.id)),
  ]);

  const automationMode = automationRows[0]?.mode ?? "off";
  const agentStatus = agentRows[0]?.relationshipStatus ?? "cold";
  const line = lineRows[0]
    ? {
        pausedReason: lineRows[0].pausedReason,
        sendDays: lineRows[0].sendDays,
        sendStartMinute: lineRows[0].sendStartMinute,
        sendEndMinute: lineRows[0].sendEndMinute,
        timeZone: lineRows[0].timeZone,
      }
    : null;

  const ownOutboxIds = [
    ...new Set([...ownOutbox.map((row) => row.id), ...(Array.isArray(run.outboxIds) ? run.outboxIds : [])]),
  ];
  const ownSends = ownSendIds(ownOutbox);
  const createdAt = run.createdAt;
  const threeDaysAgo = new Date(now.getTime() - 3 * 24 * 60 * 60 * 1000);

  const inboundMessage = run.lineId
    ? db
        .select({ id: schema.imessageMessages.id })
        .from(schema.imessageMessages)
        .where(
          and(
            eq(schema.imessageMessages.lineId, run.lineId),
            eq(schema.imessageMessages.handle, run.handle),
            eq(schema.imessageMessages.direction, "in"),
            gt(schema.imessageMessages.sentAt, createdAt)
          )
        )
        .limit(1)
    : Promise.resolve([]);
  const inboundInteraction = db
    .select({ id: schema.agentInteractions.id })
    .from(schema.agentInteractions)
    .where(
      and(
        eq(schema.agentInteractions.agentId, run.agentId),
        eq(schema.agentInteractions.direction, "inbound"),
        gt(schema.agentInteractions.occurredAt, createdAt)
      )
    )
    .limit(1);

  const ownSendFilter = ownSends.length
    ? or(isNull(schema.agentInteractions.messageSendId), notInArray(schema.agentInteractions.messageSendId, ownSends))
    : undefined;
  const ownSendFilterSend = ownSends.length ? notInArray(schema.messageSends.id, ownSends) : undefined;
  const ownOutboxFilterMsg = ownOutboxIds.length
    ? or(isNull(schema.imessageMessages.outboxId), notInArray(schema.imessageMessages.outboxId, ownOutboxIds))
    : undefined;

  const [
    inboundMessageRows,
    inboundInteractionRows,
    otherInteractionSince,
    otherSendSince,
    otherMessageSince,
    otherInteraction3d,
    otherSend3d,
    otherMessage3d,
  ] = await Promise.all([
    inboundMessage,
    inboundInteraction,
    db
      .select({ id: schema.agentInteractions.id })
      .from(schema.agentInteractions)
      .where(
        and(
          eq(schema.agentInteractions.agentId, run.agentId),
          eq(schema.agentInteractions.direction, "outbound"),
          gt(schema.agentInteractions.occurredAt, createdAt),
          ...(ownSendFilter ? [ownSendFilter] : [])
        )
      )
      .limit(1),
    db
      .select({ id: schema.messageSends.id })
      .from(schema.messageSends)
      .where(
        and(
          eq(schema.messageSends.agentId, run.agentId),
          gt(schema.messageSends.sentAt, createdAt),
          ...(ownSendFilterSend ? [ownSendFilterSend] : [])
        )
      )
      .limit(1),
    run.lineId
      ? db
          .select({ id: schema.imessageMessages.id })
          .from(schema.imessageMessages)
          .where(
            and(
              eq(schema.imessageMessages.lineId, run.lineId),
              eq(schema.imessageMessages.handle, run.handle),
              eq(schema.imessageMessages.direction, "out"),
              gt(schema.imessageMessages.sentAt, createdAt),
              ...(ownOutboxFilterMsg ? [ownOutboxFilterMsg] : [])
            )
          )
          .limit(1)
      : Promise.resolve([]),
    db
      .select({ id: schema.agentInteractions.id })
      .from(schema.agentInteractions)
      .where(
        and(
          eq(schema.agentInteractions.agentId, run.agentId),
          eq(schema.agentInteractions.direction, "outbound"),
          gte(schema.agentInteractions.occurredAt, threeDaysAgo),
          ...(ownSendFilter ? [ownSendFilter] : [])
        )
      )
      .limit(1),
    db
      .select({ id: schema.messageSends.id })
      .from(schema.messageSends)
      .where(
        and(
          eq(schema.messageSends.agentId, run.agentId),
          gte(schema.messageSends.sentAt, threeDaysAgo),
          ...(ownSendFilterSend ? [ownSendFilterSend] : [])
        )
      )
      .limit(1),
    db
      .select({ id: schema.imessageMessages.id })
      .from(schema.imessageMessages)
      .where(
        and(
          eq(schema.imessageMessages.agentId, run.agentId),
          eq(schema.imessageMessages.direction, "out"),
          gte(schema.imessageMessages.sentAt, threeDaysAgo),
          ...(ownOutboxFilterMsg ? [ownOutboxFilterMsg] : [])
        )
      )
      .limit(1),
  ]);

  return evaluateSendGuards({
    now,
    automationMode,
    runMode: run.mode,
    runStatus: run.status,
    agentStatus,
    line,
    handle: run.handle,
    inboundSinceRun: inboundMessageRows.length > 0 || inboundInteractionRows.length > 0,
    otherOutboundSinceRun:
      otherInteractionSince.length > 0 || otherSendSince.length > 0 || otherMessageSince.length > 0,
    otherOutboundLast3Days:
      otherInteraction3d.length > 0 || otherSend3d.length > 0 || otherMessage3d.length > 0,
  });
}
