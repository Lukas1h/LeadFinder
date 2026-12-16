import { and, asc, desc, eq, gte, inArray, lt, lte, or } from "drizzle-orm";
import { db } from "@/db";
import {
  agents,
  automationVersions,
  automations,
  imessageMessages,
  imessageOutbox,
  listings,
  markets,
  messagePresets,
  messageSends,
  portfolioLinks,
  replyRules,
  replyRuns,
  type AgentRelationshipStatus,
  type ImessageLine,
  type ReplyRunStatus,
} from "@/db/schema";
import { brokerageForAgent } from "@/lib/agentBrokerage";
import { isBigBrokerage } from "@/lib/bigBrokerages";
import { engineCandidates, replyFactsToFacts, type FirstReplyPreset } from "@/lib/automations/firstReply";
import { parseSpec, specTemplates } from "@/lib/automations/spec";
import { markThreadSeenThrough } from "@/lib/imessageInbox";
import { notifyAutoReplyScheduled, notifyNeedsAttention } from "@/lib/push";
import { localTime } from "./modes";
import { isLowConfidence, isSilentDecline, shouldDoNotContact, type ReplyRead } from "./intents";
import { decideRun, type SendWindow } from "./modes";
import { pickCandidate } from "./pick";
import { readReply } from "./read";
import { renderMatchedCandidates } from "./renderDb";
import { gatherCandidates, type GatheredCandidates } from "./rules";
import { markDoNotContact, warmIfStillCold } from "./stop";
import type { ExchangeMessage, ReplyFacts } from "./types";

/**
 * Step 1/8 of the reply pipeline: decide whether this inbound burst is the
 * first reply to a cold text on an automated line, then read it, match rules,
 * render candidates, pick one, and record the run in the market's mode.
 *
 * Called from the bridge ingest (lib/imessageInbox.ts) after the bubbles are
 * stored. Nothing here sends: a live run is only scheduled, and
 * lib/autoReply/dispatch.ts sends due ones. The run row is the durable record.
 */

export interface EvaluateInboundInput {
  line: ImessageLine;
  agentId: string;
  handle: string;
  /** The inbound bubble the bridge just reported. The newest bubble of the burst runs the evaluation. */
  messageId: string;
  inboundAt: Date;
  /** The agent's status before ingest warms them; only cold/ignored agents are answered. */
  relationshipBefore: AgentRelationshipStatus;
}

export interface EvaluateInboundResult {
  runId: string | null;
  /**
   * True when the burst still needs Lukas: no run, a shadow run, or a run that
   * ended cancelled/failed. The caller decides whether to push "{name}
   * replied" (once) if the thread is still unseen. Flagged and
   * awaiting_approval bursts are unseen too, so they stay false here; the
   * generic reply push is itself silenced at lib/push.ts now (2026-12-09).
   */
  notifyReply: boolean;
}

const FIRST_REPLY = "first_reply";
const FIRST_REPLY_AUTOMATION_KEY = "auto-replies";
const DAY_MS = 24 * 60 * 60 * 1000;
/** Same burst window the inbox uses: a reply's bubbles land within ten minutes. */
const BURST_WINDOW_MS = 10 * 60 * 1000;
const MAX_EXCHANGE_MESSAGES = 60;
const ACTIVE_LISTING_STATUSES = new Set(["new", "saved", "contacted", "replied", "quoted"]);

function inboxUrl(lineId: string, handle: string): string {
  return `/inbox?line=${encodeURIComponent(lineId)}&h=${encodeURIComponent(handle)}`;
}

function chosenPreview(candidate: { steps: { type: string; text?: string; body?: string; subject?: string }[] }): string {
  for (const step of candidate.steps) {
    if (step.type === "text" && step.text) return step.text.replace(/\s+/g, " ").slice(0, 120);
    if (step.type === "email" && step.body) return `Email: ${step.subject ?? ""}`.trim();
  }
  return "A reply is ready.";
}

/**
 * The first_reply graph path, when the auto-replies automation exists, is
 * switched on for the engine, and its current spec parses. Returns null for
 * "use the legacy reply_rules" — including any engine error, logged here so
 * one bad template or graph never blocks answering a reply.
 */
async function gatherFirstReplyWithEngine(
  facts: ReplyFacts,
  read: ReplyRead | null
): Promise<GatheredCandidates | null> {
  const [row] = await db
    .select({
      id: automations.id,
      engineActive: automations.engineActive,
      versionId: automationVersions.id,
      spec: automationVersions.spec,
    })
    .from(automations)
    .leftJoin(automationVersions, eq(automationVersions.id, automations.currentVersionId))
    .where(and(eq(automations.key, FIRST_REPLY_AUTOMATION_KEY), eq(automations.kind, FIRST_REPLY)))
    .limit(1);
  if (!row || !row.engineActive) return null;
  if (!row.versionId || !row.spec) {
    console.error("autoReply trigger: first_reply automation has no current version; falling back to legacy reply_rules");
    return null;
  }
  const parsed = parseSpec(row.spec);
  if (!parsed.ok) {
    console.error(
      "autoReply trigger: first_reply automation spec is invalid; falling back to legacy reply_rules",
      parsed.issues
    );
    return null;
  }

  try {
    const names = specTemplates(parsed.spec);
    const presetMap = new Map<string, FirstReplyPreset>();
    if (names.length > 0) {
      const rows = await db
        .select({
          id: messagePresets.id,
          name: messagePresets.name,
          systemKey: messagePresets.systemKey,
          channel: messagePresets.channel,
          enabled: messagePresets.enabled,
          archivedAt: messagePresets.archivedAt,
        })
        .from(messagePresets)
        .where(or(inArray(messagePresets.systemKey, names), inArray(messagePresets.name, names)));
      // Name lookup prefers enabled, non-archived presets; system_key wins
      // over name when a template ref could match both (spec.ts's contract).
      const byHealth = [...rows].sort(
        (a, b) =>
          Number(b.enabled) - Number(a.enabled) || Number(a.archivedAt != null) - Number(b.archivedAt != null)
      );
      for (const preset of byHealth) {
        if (!presetMap.has(preset.name)) presetMap.set(preset.name, { id: preset.id, channel: preset.channel });
      }
      for (const preset of rows) {
        if (preset.systemKey) presetMap.set(preset.systemKey, { id: preset.id, channel: preset.channel });
      }
    }
    return engineCandidates(parsed.spec, replyFactsToFacts(facts, read), new Date(), presetMap, row.id);
  } catch (engineError) {
    console.error("autoReply trigger: first_reply engine error; falling back to legacy reply_rules", engineError);
    return null;
  }
}

export async function evaluateInboundReply(input: EvaluateInboundInput): Promise<EvaluateInboundResult> {
  let runId: string | null = null;
  /**
   * In approve/live the flow owns the agent's status (ingest no longer warms
   * on a reply). Anything that ends the evaluation without a `set_status`
   * step falls back to the plain reply-means-warm rule — only if the agent is
   * still cold/ignored, so it can't undo a step or a decline.
   */
  let flowOwnsStatus = false;
  const noRun = async (notifyReply = true): Promise<EvaluateInboundResult> => {
    if (flowOwnsStatus) {
      try {
        await warmIfStillCold(input.agentId);
      } catch (warmError) {
        console.error("autoReply trigger: fallback warm failed", warmError);
      }
    }
    return { runId: null, notifyReply };
  };
  try {
    const line = input.line;
    if (!line.marketKey) return await noRun();

    const [market] = await db
      .select({ key: markets.key, label: markets.label, mode: markets.autoReplyMode })
      .from(markets)
      .where(eq(markets.key, line.marketKey));
    if (!market) return await noRun();
    flowOwnsStatus = market.mode === "approve" || market.mode === "live";
    // Auto replies only ever text a phone number.
    if (input.handle.includes("@")) return await noRun();
    if (market.mode === "off") return await noRun();

    const [newest] = await db
      .select({ id: imessageMessages.id, sentAt: imessageMessages.sentAt, body: imessageMessages.body })
      .from(imessageMessages)
      .where(
        and(
          eq(imessageMessages.lineId, line.id),
          eq(imessageMessages.handle, input.handle),
          eq(imessageMessages.direction, "in")
        )
      )
      .orderBy(desc(imessageMessages.sentAt), desc(imessageMessages.id))
      .limit(1);
    // The bridge reports a burst bubble by bubble. Only the newest one runs the
    // evaluation, so a three-line reply is read and answered once. This bubble
    // is covered by that evaluation: don't warm or push for it here.
    if (!newest || newest.id !== input.messageId) return { runId: null, notifyReply: false };

    const [lastOutbound] = await db
      .select({ sentAt: imessageMessages.sentAt })
      .from(imessageMessages)
      .where(
        and(
          eq(imessageMessages.lineId, line.id),
          eq(imessageMessages.handle, input.handle),
          eq(imessageMessages.direction, "out"),
          lte(imessageMessages.sentAt, newest.sentAt)
        )
      )
      .orderBy(desc(imessageMessages.sentAt), desc(imessageMessages.id))
      .limit(1);
    if (!lastOutbound) return await noRun();

    const burstStart = new Date(Math.max(newest.sentAt.getTime() - DAY_MS, lastOutbound.sentAt.getTime()));

    // Any inbound older than this burst means the agent already answered at
    // some point (even if automation was off then), so this isn't the first
    // reply. Later automated follow-up flows get their own rule keys; this one
    // only handles the first answer to a cold text.
    const earlierBurstCutoff = new Date(newest.sentAt.getTime() - BURST_WINDOW_MS);
    const [earlierInbound] = await db
      .select({ id: imessageMessages.id })
      .from(imessageMessages)
      .where(
        and(
          eq(imessageMessages.lineId, line.id),
          eq(imessageMessages.handle, input.handle),
          eq(imessageMessages.direction, "in"),
          lt(imessageMessages.sentAt, earlierBurstCutoff)
        )
      )
      .limit(1);
    if (earlierInbound) return await noRun();

    if (input.relationshipBefore !== "cold" && input.relationshipBefore !== "ignored") {
      return await noRun();
    }

    const [agent] = await db
      .select({
        id: agents.id,
        name: agents.name,
        email: agents.email,
        brokerage: agents.brokerage,
        homeCity: agents.homeCity,
        licenseState: agents.licenseState,
        newAgentAddedAt: agents.newAgentAddedAt,
        relationshipStatus: agents.relationshipStatus,
      })
      .from(agents)
      .where(eq(agents.id, input.agentId));
    if (!agent) return await noRun();

    // Which cold text is being answered: the auto_cold outbox row, or the
    // message_sends row a confirmed cold text created (record.ts). Newest wins
    // when both exist.
    const [coldOutbox] = await db
      .select({
        id: imessageOutbox.id,
        createdAt: imessageOutbox.createdAt,
        sentAt: imessageOutbox.sentAt,
        presetId: imessageOutbox.presetId,
        variantId: imessageOutbox.variantId,
        listingId: imessageOutbox.listingId,
      })
      .from(imessageOutbox)
      .where(
        and(
          eq(imessageOutbox.lineId, line.id),
          eq(imessageOutbox.recipientPhone, input.handle),
          eq(imessageOutbox.kind, "auto_cold"),
          inArray(imessageOutbox.status, ["sent", "sending"]),
          lte(imessageOutbox.createdAt, newest.sentAt)
        )
      )
      .orderBy(desc(imessageOutbox.createdAt))
      .limit(1);

    const [coldSend] = await db
      .select({
        id: messageSends.id,
        sentAt: messageSends.sentAt,
        presetId: messageSends.presetId,
        variantId: messageSends.variantId,
        listingId: messageSends.listingId,
      })
      .from(messageSends)
      .where(
        and(
          eq(messageSends.agentId, agent.id),
          eq(messageSends.channel, "sms"),
          lte(messageSends.sentAt, newest.sentAt)
        )
      )
      .orderBy(desc(messageSends.sentAt))
      .limit(1);

    const outboxAt = coldOutbox ? coldOutbox.sentAt ?? coldOutbox.createdAt : null;
    const sendAt = coldSend?.sentAt ?? null;
    const useOutbox = outboxAt != null && (sendAt == null || outboxAt.getTime() >= sendAt.getTime());
    const coldPresetId = useOutbox ? coldOutbox?.presetId ?? null : coldSend?.presetId ?? null;
    const coldVariantId = useOutbox ? coldOutbox?.variantId ?? null : coldSend?.variantId ?? null;
    const coldListingId = useOutbox ? coldOutbox?.listingId ?? null : coldSend?.listingId ?? null;
    const coldAt = useOutbox ? outboxAt : sendAt;
    if (!coldAt) return await noRun();

    const [priorRun] = await db
      .select({ id: replyRuns.id, status: replyRuns.status })
      .from(replyRuns)
      .where(
        and(
          eq(replyRuns.lineId, line.id),
          eq(replyRuns.handle, input.handle),
          eq(replyRuns.flowStep, FIRST_REPLY)
        )
      )
      .orderBy(desc(replyRuns.createdAt))
      .limit(1);
    if (priorRun) {
      // A new inbound invalidates a queued or awaiting reply: cancel it and
      // re-run over the whole exchange, as the design asks.
      if (priorRun.status === "awaiting_approval" || priorRun.status === "scheduled") {
        await db
          .update(replyRuns)
          .set({
            status: "cancelled",
            flagReason: "The agent texted again before this reply went out.",
            decidedAt: new Date(),
          })
          .where(eq(replyRuns.id, priorRun.id));
      } else {
        return await noRun();
      }
    }

    const exchangeStart = new Date(Math.min(coldAt.getTime(), burstStart.getTime()));
    const rawExchange = await db
      .select({
        direction: imessageMessages.direction,
        body: imessageMessages.body,
        sentAt: imessageMessages.sentAt,
      })
      .from(imessageMessages)
      .where(
        and(
          eq(imessageMessages.lineId, line.id),
          eq(imessageMessages.handle, input.handle),
          gte(imessageMessages.sentAt, exchangeStart),
          lte(imessageMessages.sentAt, newest.sentAt)
        )
      )
      .orderBy(desc(imessageMessages.sentAt), desc(imessageMessages.id))
      .limit(MAX_EXCHANGE_MESSAGES);
    const exchange: ExchangeMessage[] = rawExchange
      .reverse()
      .map((row) => ({
        direction: row.direction === "in" ? ("in" as const) : ("out" as const),
        body: row.body,
        sentAt: row.sentAt,
      }));

    const [run] = await db
      .insert(replyRuns)
      .values({
        lineId: line.id,
        agentId: agent.id,
        handle: input.handle,
        messageId: newest.id,
        flowStep: FIRST_REPLY,
        mode: market.mode,
        status: "evaluating",
      })
      .returning({ id: replyRuns.id });
    runId = run.id;

    const brokerage = await brokerageForAgent(agent.id, agent.brokerage);

    // Listing context: the cold text's listing first, else the agent's newest
    // open one. "Active listing" is any listing still in the working pipeline.
    const agentListings = await db
      .select({
        id: listings.id,
        address: listings.address,
        city: listings.city,
        state: listings.state,
        status: listings.status,
      })
      .from(listings)
      .where(eq(listings.agentId, agent.id))
      .orderBy(desc(listings.foundAt))
      .limit(20);
    let primaryListing = coldListingId ? agentListings.find((row) => row.id === coldListingId) ?? null : null;
    if (!primaryListing && coldListingId) {
      const [row] = await db
        .select({
          id: listings.id,
          address: listings.address,
          city: listings.city,
          state: listings.state,
          status: listings.status,
        })
        .from(listings)
        .where(eq(listings.id, coldListingId));
      primaryListing = row ?? null;
    }
    primaryListing ??= agentListings[0] ?? null;

    const [portfolioLink] = await db
      .select({ id: portfolioLinks.id })
      .from(portfolioLinks)
      .where(eq(portfolioLinks.agentId, agent.id))
      .limit(1);

    const context = {
      agentName: agent.name,
      brokerage,
      address: primaryListing?.address ?? null,
      city: primaryListing?.city ?? agent.homeCity,
      marketLabel: market.label,
      linePhone: line.phone,
    };
    const read = await readReply(exchange, context);

    const local = localTime(newest.sentAt, line.timeZone);
    const facts = {
      intent: read?.intent ?? "other",
      market: line.marketKey,
      lineId: line.id,
      coldPresetId,
      coldVariantId,
      bigBrokerage: isBigBrokerage(brokerage),
      hasActiveListing: agentListings.some((row) => ACTIVE_LISTING_STATUSES.has(row.status)),
      newAgent: agent.newAgentAddedAt != null,
      hasPortfolioLink: !!portfolioLink,
      hasEmail: !!agent.email?.trim(),
      messageHasEmail: !!read?.email,
      weekday: local.weekday,
      localMinute: local.minute,
      replyMinutes: Math.max(0, Math.round((newest.sentAt.getTime() - lastOutbound.sentAt.getTime()) / 60000)),
    };

    let gathered = await gatherFirstReplyWithEngine(facts, read);
    if (!gathered) {
      const rules = await db
        .select()
        .from(replyRules)
        .where(and(eq(replyRules.enabled, true), eq(replyRules.flowStep, FIRST_REPLY)))
        .orderBy(asc(replyRules.position), asc(replyRules.createdAt));
      gathered = gatherCandidates(rules, facts);
    }

    const renderContext = {
      agentId: agent.id,
      agentName: agent.name,
      agentEmail: agent.email,
      agentBrokerage: brokerage,
      address: primaryListing?.address ?? null,
      city: primaryListing?.city ?? agent.homeCity,
      state: primaryListing?.state ?? agent.licenseState,
      marketKey: line.marketKey,
      readEmail: read?.email ?? null,
    };
    const rendered = await renderMatchedCandidates(gathered.candidates, renderContext);

    // STOP / hostile never gets a reply and is recorded by the same path the
    // inbox's auto-decline uses. Shadow mode only logs: it never marks the
    // agent. (In an off/shadow market ingest's own rule-based auto-decline
    // still runs; in approve/live the flow — this path — owns the status.)
    // A confident plain no takes the same path: declined, no text back.
    const doNotContact = !!read && (shouldDoNotContact(read) || isSilentDecline(read));
    if (read && doNotContact && market.mode !== "shadow") {
      await markDoNotContact({
        agentId: agent.id,
        agentName: agent.name,
        relationshipStatus: input.relationshipBefore,
        handle: input.handle,
        sentAt: newest.sentAt,
        body: newest.body,
        burstText: exchange
          .filter((row) => row.direction === "in")
          .map((row) => row.body?.trim())
          .filter((body): body is string => !!body)
          .join("\n"),
      });
    }

    // No second call when there is nothing to choose from, the read is too
    // uncertain to answer, a rule hands this to Lukas, or the agent asked not
    // to be contacted. The decision below flags/do-not-contacts those.
    const pick =
      read && !isLowConfidence(read) && !doNotContact && !gathered.handoff && rendered.candidates.length > 0
        ? await pickCandidate(exchange, rendered.candidates, context)
        : null;

    const window: SendWindow = {
      sendDays: line.sendDays,
      sendStartMinute: line.sendStartMinute,
      sendEndMinute: line.sendEndMinute,
      timeZone: line.timeZone,
    };
    const decision = decideRun({
      mode: market.mode,
      read,
      candidateCount: rendered.candidates.length,
      handoff: gathered.handoff,
      pick,
      now: new Date(),
      window,
    });

    const chosenIndex =
      decision.status === "shadow" || decision.status === "awaiting_approval" || decision.status === "scheduled"
        ? pick?.choice ?? null
        : null;
    const chosen = chosenIndex == null ? null : rendered.candidates[chosenIndex] ?? null;

    await db
      .update(replyRuns)
      .set({
        read: (read as unknown as Record<string, unknown> | null) ?? null,
        ruleIds: gathered.ruleIds,
        candidates: rendered.candidates as unknown[],
        chosenIndex,
        aiReason: [pick?.reason, pick?.agentWants ? `They want: ${pick.agentWants}` : null]
          .filter(Boolean)
          .join(" ") || null,
        flagReason: decision.flagReason ?? null,
        status: decision.status as ReplyRunStatus,
        scheduledFor: decision.scheduledFor ?? null,
        decidedAt: new Date(),
      })
      .where(eq(replyRuns.id, run.id));

    const name = agent.name || input.handle;
    const url = inboxUrl(line.id, input.handle);
    // Pushes: the instant a live run is queued, so Lukas can open the inbox
    // and cancel it inside the 1-4 minute delay; and when the engine flags
    // the reply (it doesn't know what to do), so he takes over by hand.
    if (decision.status === "scheduled" && decision.scheduledFor) {
      try {
        await notifyAutoReplyScheduled({
          agentName: name,
          preview: chosen ? chosenPreview(chosen) : "A reply is ready.",
          url,
          scheduledFor: decision.scheduledFor,
        });
      } catch (pushError) {
        // A missing VAPID key or a dead subscription must never fail the run.
        console.error("autoReply scheduled push failed", pushError);
      }
    }
    if (decision.status === "flagged") {
      try {
        await notifyNeedsAttention({
          agentName: name,
          reason: decision.flagReason ?? "Auto reply flagged",
          url,
        });
      } catch (pushError) {
        console.error("autoReply flagged push failed", pushError);
      }
    }

    // Needs attention (docs/AGENT-GUIDE.md): a burst the automation fully
    // handled is marked seen, so it never shows a dot or pushes. Everything
    // else stays unseen for Lukas. The run's status is already stored: these
    // two are bookkeeping and must never turn a scheduled reply into a flagged
    // one, so failures are only logged.
    try {
      if (flowOwnsStatus && (decision.status === "scheduled" || decision.status === "do_not_contact")) {
        await markThreadSeenThrough(line.id, input.handle, newest.sentAt);
      }
      if (flowOwnsStatus && (decision.status === "flagged" || decision.status === "shadow")) {
        // The flow ended without a set_status step: fall back to the plain
        // reply-means-warm rule. do_not_contact keeps stop.ts's decline.
        await warmIfStillCold(agent.id);
      }
    } catch (bookkeepingError) {
      console.error("autoReply trigger: post-decision bookkeeping failed", run.id, bookkeepingError);
    }
    // Flagged / awaiting_approval are unseen too. Flagged already pushed
    // needs-attention above, so the caller's generic push stays off for it
    // (no double-notify); awaiting_approval likewise waits for its own
    // scheduled push at approval time.
    const notifyReply = !(
      decision.status === "flagged" ||
      decision.status === "awaiting_approval" ||
      decision.status === "scheduled" ||
      (decision.status === "do_not_contact" && flowOwnsStatus)
    );

    return { runId: run.id, notifyReply };
  } catch (err) {
    console.error("autoReply trigger failed", err);
    if (flowOwnsStatus) {
      // A failed evaluation is a "no run / flagged" ending: fallback warm, but
      // never let it mask the original failure.
      try {
        await warmIfStillCold(input.agentId);
      } catch (warmError) {
        console.error("autoReply trigger: fallback warm failed", warmError);
      }
    }
    if (runId) {
      try {
        await db
          .update(replyRuns)
          .set({
            status: "flagged" as ReplyRunStatus,
            flagReason: `Evaluation failed: ${err instanceof Error ? err.message : String(err)}`,
            decidedAt: new Date(),
          })
          .where(eq(replyRuns.id, runId));
      } catch (updateError) {
        console.error("autoReply trigger: couldn't flag the run", updateError);
      }
      // A failed evaluation is needs-attention too (notifyReply stays false
      // so the caller's generic push doesn't double it).
      try {
        const [failedAgent] = await db
          .select({ name: agents.name })
          .from(agents)
          .where(eq(agents.id, input.agentId));
        await notifyNeedsAttention({
          agentName: failedAgent?.name || input.handle,
          reason: `Evaluation failed: ${err instanceof Error ? err.message : String(err)}`,
          url: inboxUrl(input.line.id, input.handle),
        });
      } catch (pushError) {
        console.error("autoReply evaluation-failed push failed", pushError);
      }
    }
    // Without a run the caller decides via pushReplyIfUnseen (needs-attention
    // kind now); notifyReply keeps this ending shaped like the other no-run
    // ones for the caller.
    return { runId, notifyReply: !runId };
  }
}
