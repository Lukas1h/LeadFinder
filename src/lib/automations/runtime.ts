import { and, asc, eq, gte, inArray, isNull, lt, lte, ne, or, sql } from "drizzle-orm";
import { db } from "@/db";
import {
  ACTIVE_AUTOMATION_RUN_STATUSES,
  agents,
  automationRuns,
  automationVersions,
  automations,
  imessageLines,
  imessageOutbox,
  listings,
  type AgentRelationshipStatus,
  type Automation,
  type AutomationRun,
  type AutomationRunStatus,
  type ImessageLine,
} from "@/db/schema";
import { setAgentRelationshipStatus } from "@/lib/agentIdentity";
import { startOfLocalDay } from "@/lib/autoOutreach/pacing";
import { notifyAutomationApprovals, notifyAutomationHandoff } from "@/lib/push";
import { walk } from "./interpreter";
import {
  checkSend,
  dedupeKeyFor,
  effectiveQuietDays,
  nextLiveSendAt,
  scheduleForSend,
  scheduleForWait,
} from "./guards";
import { loadBaseFacts } from "./baseFacts";
import { renderSend, type RenderAgent, type RenderListing } from "./render";
import { getSource } from "./sources";
import { automatedThreadsFor } from "./threads";
import { agentsInActiveAutomation } from "./active";
import { queuePendingSend } from "./send";
import {
  parseSpec,
  type AutomationSpec,
  type Facts,
  type PendingSend,
  type RunContext,
  type SourceItem,
  type TraceEntry,
  type TraceOutcome,
  type AutomatedThread,
} from "./spec";

/**
 * The automation runtime: enrollment, dispatch, approvals and inbound ends.
 *
 * Every write here follows one rule: one status change = one TraceEntry +
 * updated_at, and terminal statuses (anything outside ACTIVE_ automation run
 * statuses) get finished_at. Inserts use ON CONFLICT DO NOTHING so the unique
 * (automation, dedupe_key) index and the one-active-run-per-agent partial index
 * arbitrate races; a conflict is simply skipped.
 */

const APPROVAL_TTL_MS = 72 * 60 * 60 * 1000;
const LEASE_MS = 2 * 60 * 1000;
const HOUSE_TIME_ZONE = "America/Los_Angeles";

export interface EnrollmentResult {
  automationId: string;
  automationKey: string;
  scanned: number;
  enrolled: number;
  skipped: number;
  failed: number;
  statuses: Record<string, number>;
  firstApprovalLabel: string | null;
}

export interface EnrollDueResult {
  automations: number;
  checked: number;
  enrolled: number;
  skipped: number;
  failed: number;
}

export interface DispatchRunsResult {
  checked: number;
  sent: number;
  cancelled: number;
  failed: number;
  waiting: number;
  scheduled: number;
  rescheduled: number;
  approvals: number;
}

export interface ExpireApprovalsResult {
  expired: number;
}

export interface InboundEndResult {
  ended: number;
  cancelled: number;
}

function traceEntry(node: string | null | undefined, outcome: TraceOutcome, now: Date, note?: string): TraceEntry {
  const entry: TraceEntry = { node: node ?? "", at: now.toISOString(), outcome };
  if (note) entry.note = note;
  return entry;
}

function readTrace(value: unknown): TraceEntry[] {
  return Array.isArray(value) ? (value as TraceEntry[]) : [];
}

function readTraceIds(run: Pick<AutomationRun, "outboxIds">): string[] {
  return Array.isArray(run.outboxIds) ? run.outboxIds : [];
}

function parseRunContext(value: unknown): RunContext {
  const raw = (value && typeof value === "object" ? value : {}) as Partial<RunContext>;
  return {
    source: typeof raw.source === "string" ? raw.source : "",
    label: typeof raw.label === "string" ? raw.label : "",
    facts: raw.facts && typeof raw.facts === "object" ? (raw.facts as Facts) : {},
    renderExtras: raw.renderExtras && typeof raw.renderExtras === "object" ? raw.renderExtras : {},
  };
}

function parsePendingSend(value: unknown): PendingSend | null {
  if (!value || typeof value !== "object") return null;
  const raw = value as Partial<PendingSend>;
  if (
    typeof raw.node !== "string" ||
    (raw.feed !== undefined && typeof raw.feed !== "string") ||
    typeof raw.presetId !== "string" ||
    typeof raw.variantId !== "string" ||
    !Array.isArray(raw.parts) ||
    !raw.parts.every((part) => typeof part === "string")
  ) {
    return null;
  }
  const templates = Array.isArray(raw.templates)
    ? raw.templates.filter(
        (t): t is PendingSend["templates"][number] =>
          !!t &&
          typeof t === "object" &&
          typeof (t as { template?: unknown }).template === "string" &&
          typeof (t as { presetId?: unknown }).presetId === "string" &&
          typeof (t as { variantId?: unknown }).variantId === "string"
      )
    : [];
  return {
    node: raw.node,
    feed: typeof raw.feed === "string" ? raw.feed : "",
    parts: raw.parts,
    presetId: raw.presetId,
    variantId: raw.variantId,
    templates,
  };
}

function statusChangesApply(mode: string): boolean {
  return mode !== "shadow" && mode !== "off";
}

async function applyStatusChanges(
  agentId: string,
  changes: { node: string; status: string }[],
  mode: string
): Promise<void> {
  if (!statusChangesApply(mode)) return;
  for (const change of changes) {
    await setAgentRelationshipStatus(agentId, change.status as AgentRelationshipStatus);
  }
}

async function cancelPendingOutbox(runId: string, reason: string): Promise<number> {
  const rows = await db
    .update(imessageOutbox)
    .set({ status: "cancelled", error: reason })
    .where(and(eq(imessageOutbox.automationRunId, runId), eq(imessageOutbox.status, "pending")))
    .returning({ id: imessageOutbox.id });
  return rows.length;
}

async function pushHandoff(automation: Pick<Automation, "name" | "key">, context: RunContext, reason: string): Promise<void> {
  try {
    await notifyAutomationHandoff(
      `${automation.name} handed off`,
      [context.label, reason].filter(Boolean).join(" — ") || "Lukas to take over.",
      `/automations/${encodeURIComponent(automation.key)}`
    );
  } catch (err) {
    console.error("automation handoff push failed", automation.key, err);
  }
}

type LineRow = Pick<
  ImessageLine,
  | "id"
  | "sendDays"
  | "sendStartMinute"
  | "sendEndMinute"
  | "timeZone"
  | "minGapSeconds"
  | "maxGapSeconds"
>;

const LINE_WINDOW_COLUMNS = {
  id: imessageLines.id,
  sendDays: imessageLines.sendDays,
  sendStartMinute: imessageLines.sendStartMinute,
  sendEndMinute: imessageLines.sendEndMinute,
  timeZone: imessageLines.timeZone,
  minGapSeconds: imessageLines.minGapSeconds,
  maxGapSeconds: imessageLines.maxGapSeconds,
};

const AGENT_RENDER_COLUMNS = {
  id: agents.id,
  name: agents.name,
  phone: agents.phone,
  brokerage: agents.brokerage,
  homeCity: agents.homeCity,
  licenseState: agents.licenseState,
};

const LISTING_RENDER_COLUMNS = {
  id: listings.id,
  address: listings.address,
  city: listings.city,
  state: listings.state,
  agentName: listings.agentName,
};

async function loadRenderRows(agentIds: string[], listingIds: string[]): Promise<{
  agentsById: Map<string, RenderAgent & { id: string }>;
  listingsById: Map<string, RenderListing & { id: string }>;
}> {
  const [agentRows, listingRows] = await Promise.all([
    agentIds.length
      ? db.select(AGENT_RENDER_COLUMNS).from(agents).where(inArray(agents.id, agentIds))
      : Promise.resolve([] as (RenderAgent & { id: string })[]),
    listingIds.length
      ? db.select(LISTING_RENDER_COLUMNS).from(listings).where(inArray(listings.id, listingIds))
      : Promise.resolve([] as (RenderListing & { id: string })[]),
  ]);
  return {
    agentsById: new Map(agentRows.map((row) => [row.id, row])),
    listingsById: new Map(listingRows.map((row) => [row.id, row])),
  };
}

/**
 * Scans every non-off automation whose trigger interval has elapsed and
 * enrolls its source's new agents. Each automation claims its own
 * last_enrolled_at with a conditional update so overlapping passes can't run
 * the same automation twice.
 */
export async function enrollDue(now: Date = new Date()): Promise<EnrollDueResult> {
  const result: EnrollDueResult = { automations: 0, checked: 0, enrolled: 0, skipped: 0, failed: 0 };
  // Only follow_up automations run on this engine; cold_outreach / first_reply
  // rows keep mode "off" and are driven by their own runtimes.
  const rows = await db
    .select({ automation: automations, spec: automationVersions.spec })
    .from(automations)
    .leftJoin(automationVersions, eq(automationVersions.id, automations.currentVersionId))
    .where(and(ne(automations.mode, "off"), eq(automations.kind, "follow_up")));
  result.automations = rows.length;

  for (const row of rows) {
    if (!row.spec) continue;
    const parsed = parseSpec(row.spec);
    if (!parsed.ok) {
      console.error("automation enroll: invalid spec", row.automation.key, parsed.issues[0]?.message);
      result.failed++;
      continue;
    }
    const everyMs = parsed.spec.trigger.everyMinutes * 60_000;
    const last = row.automation.lastEnrolledAt;
    if (last && now.getTime() - last.getTime() < everyMs) continue;

    const cutoff = new Date(now.getTime() - everyMs);
    const claimed = await db
      .update(automations)
      .set({ lastEnrolledAt: now })
      .where(
        and(
          eq(automations.id, row.automation.id),
          eq(automations.kind, "follow_up"),
          ne(automations.mode, "off"),
          or(isNull(automations.lastEnrolledAt), lte(automations.lastEnrolledAt, cutoff))
        )
      )
      .returning({ id: automations.id });
    if (claimed.length === 0) continue;

    result.checked++;
    try {
      const enrolled = await enrollAutomation(row.automation, now);
      result.enrolled += enrolled.enrolled;
      result.skipped += enrolled.skipped;
      result.failed += enrolled.failed;
    } catch (err) {
      result.failed++;
      console.error("automation enroll failed", row.automation.key, err);
    }
  }
  return result;
}

/**
 * One enrollment pass for one automation. Read-only against the source and
 * registries; all writes are the runs it inserts (plus relationship status
 * changes from set_status nodes, never in shadow mode).
 */
export async function enrollAutomation(automation: Automation, now: Date = new Date()): Promise<EnrollmentResult> {
  const result: EnrollmentResult = {
    automationId: automation.id,
    automationKey: automation.key,
    scanned: 0,
    enrolled: 0,
    skipped: 0,
    failed: 0,
    statuses: {},
    firstApprovalLabel: null,
  };
  const mode = automation.mode;
  if (automation.kind !== "follow_up") return result;
  if (mode !== "shadow" && mode !== "approve" && mode !== "live") return result;
  if (!automation.currentVersionId) return result;

  const [version] = await db
    .select({ id: automationVersions.id, spec: automationVersions.spec })
    .from(automationVersions)
    .where(eq(automationVersions.id, automation.currentVersionId))
    .limit(1);
  if (!version) return result;
  const parsed = parseSpec(version.spec);
  if (!parsed.ok) {
    console.error("automation enrollment: invalid spec", automation.key, parsed.issues[0]?.message);
    result.failed++;
    return result;
  }
  const spec = parsed.spec;
  const source = getSource(spec.trigger.source);
  if (!source) {
    console.error("automation enrollment: unknown source", automation.key, spec.trigger.source);
    result.failed++;
    return result;
  }

  const dayStart = startOfLocalDay(now, HOUSE_TIME_ZONE);
  const [countRow] = await db
    .select({ n: sql<number>`count(*)::int` })
    .from(automationRuns)
    .where(and(eq(automationRuns.automationId, automation.id), gte(automationRuns.createdAt, dayStart)));
  let slots = spec.limits.maxEnrollPerDay - Number(countRow?.n ?? 0);
  if (slots <= 0) return result;

  const items = await source.load(spec.trigger.params ?? {}, now);
  result.scanned = items.length;
  if (items.length === 0) return result;

  const threads = await automatedThreadsFor(items.map((item) => item.agentId));

  // Thread + market + dedupe key, before any further queries.
  const preliminary: { item: SourceItem; thread: AutomatedThread; dedupeKey: string }[] = [];
  const seenKeys = new Set<string>();
  const allowedMarkets = spec.limits.markets;
  for (const item of items) {
    const thread = threads.get(item.agentId);
    if (!thread) {
      result.skipped++;
      continue;
    }
    if (allowedMarkets.length > 0 && (!thread.marketKey || !allowedMarkets.includes(thread.marketKey))) {
      result.skipped++;
      continue;
    }
    const key = dedupeKeyFor(item, spec.limits.once, mode);
    if (seenKeys.has(key)) {
      result.skipped++;
      continue;
    }
    seenKeys.add(key);
    preliminary.push({ item, thread, dedupeKey: key });
  }
  if (preliminary.length === 0) return result;

  const existingKeys = await db
    .select({ dedupeKey: automationRuns.dedupeKey })
    .from(automationRuns)
    .where(
      and(
        eq(automationRuns.automationId, automation.id),
        inArray(automationRuns.dedupeKey, preliminary.map((c) => c.dedupeKey))
      )
    );
  const existing = new Set(existingKeys.map((row) => row.dedupeKey));

  const activeAgents = await agentsInActiveAutomation();
  let candidates: typeof preliminary = [];
  for (const candidate of preliminary) {
    if (existing.has(candidate.dedupeKey)) {
      result.skipped++;
      continue;
    }
    if (activeAgents.has(candidate.item.agentId)) {
      result.skipped++;
      continue;
    }
    candidates.push(candidate);
  }
  if (candidates.length === 0) return result;

  const threadsForFacts = new Map(candidates.map((c) => [c.item.agentId, c.thread]));
  const factsById = await loadBaseFacts(
    candidates.map((c) => c.item.agentId),
    threadsForFacts,
    now
  );
  const quietFloor = effectiveQuietDays(spec.limits.quietDays);
  candidates = candidates.filter((candidate) => {
    const days = factsById.get(candidate.item.agentId)?.daysSinceLastOutbound;
    if (typeof days === "number" && days < quietFloor) {
      result.skipped++;
      return false;
    }
    return true;
  });
  if (candidates.length === 0) return result;

  const listingIds = [
    ...new Set(
      candidates
        .map((c) => c.item.listingId)
        .filter((id): id is string => typeof id === "string" && id.length > 0)
    ),
  ];
  const { agentsById, listingsById } = await loadRenderRows(
    [...new Set(candidates.map((c) => c.item.agentId))],
    listingIds
  );
  const lineIds = [...new Set(candidates.map((c) => c.thread.lineId))];
  const lineRows: LineRow[] = lineIds.length
    ? await db.select(LINE_WINDOW_COLUMNS).from(imessageLines).where(inArray(imessageLines.id, lineIds))
    : [];
  const linesById = new Map(lineRows.map((line) => [line.id, line]));

  // Per-line cursor for live-mode batch staggering during this enrollment pass.
  const lastScheduledByLine = new Map<string, Date>();
  let approvalCount = 0;
  let firstApprovalLabel: string | null = null;

  for (const candidate of candidates) {
    if (slots <= 0) break;
    const { item, thread, dedupeKey } = candidate;
    const agent = agentsById.get(item.agentId);
    if (!agent) {
      result.failed++;
      continue;
    }
    const facts: Facts = { ...(factsById.get(item.agentId) ?? {}), ...item.facts };
    const context: RunContext = {
      source: spec.trigger.source,
      label: item.label,
      facts,
      renderExtras: item.renderExtras,
    };
    const listing = item.listingId ? listingsById.get(item.listingId) ?? null : null;
    const line = linesById.get(thread.lineId) ?? null;

    let walked;
    try {
      walked = walk(spec, spec.start, facts, now);
    } catch (err) {
      result.failed++;
      console.error("automation walk failed", automation.key, item.agentId, err);
      continue;
    }

    const stop = walked.stop;
    if (stop.kind === "end") {
      // No row for a walk that ends without a send/wait/handoff; status
      // changes passed on the way still apply in a non-shadow mode.
      try {
        await applyStatusChanges(item.agentId, walked.statusChanges, mode);
      } catch (err) {
        console.error("automation enrollment: status change failed", automation.key, item.agentId, err);
      }
      result.skipped++;
      continue;
    }

    const trace: TraceEntry[] = [...walked.trace];
    let status: AutomationRunStatus;
    const cursor: string | null = stop.node;
    let scheduledFor: Date | null = null;
    let pending: PendingSend | null = null;
    let reason: string | null = null;
    let finishedAt: Date | null = null;

    if (stop.kind === "send") {
      const node = spec.nodes[stop.node];
      if (!node || node.type !== "send") {
        result.failed++;
        continue;
      }
      const rendered = await renderSend(node, context, agent, listing, stop.node);
      if ("error" in rendered) {
        status = "failed";
        reason = rendered.error;
        finishedAt = now;
        trace.push(traceEntry(stop.node, "error", now, rendered.error));
      } else {
        pending = rendered;
        if (mode === "shadow") {
          status = "shadow";
          finishedAt = now;
          trace.push(traceEntry(stop.node, "rendered", now, "shadow"));
        } else if (mode === "approve") {
          status = "awaiting_approval";
          trace.push(traceEntry(stop.node, "rendered", now, "awaiting approval"));
        } else {
          status = "scheduled";
          if (line) {
            const at = nextLiveSendAt(now, line, lastScheduledByLine.get(line.id) ?? null);
            lastScheduledByLine.set(line.id, at);
            scheduledFor = at;
          } else {
            scheduledFor = now;
          }
          trace.push(traceEntry(stop.node, "rendered", now, "scheduled"));
        }
      }
    } else if (stop.kind === "wait") {
      status = "waiting";
      scheduledFor = scheduleForWait(now, stop.ms, line);
      trace.push(traceEntry(stop.node, "waited", now, scheduledFor.toISOString()));
    } else if (stop.kind === "handoff") {
      status = "handed_off";
      reason = stop.reason;
      finishedAt = now;
      trace.push(traceEntry(stop.node, "end", now, `handed off: ${stop.reason}`));
    } else {
      // choose is only valid in first_reply automations.
      status = "failed";
      reason = "Choose nodes are only valid in first_reply automations.";
      finishedAt = now;
      trace.push(traceEntry(stop.node, "error", now, reason));
    }

    const inserted = await db
      .insert(automationRuns)
      .values({
        automationId: automation.id,
        versionId: version.id,
        agentId: item.agentId,
        lineId: thread.lineId,
        handle: thread.handle,
        dedupeKey,
        listingId: item.listingId,
        mode,
        status,
        cursor,
        scheduledFor,
        context: context as unknown as Record<string, unknown>,
        pending: pending ? (pending as unknown as Record<string, unknown>) : null,
        trace,
        outboxIds: [],
        reason,
        createdAt: now,
        updatedAt: now,
        finishedAt,
      })
      .onConflictDoNothing()
      .returning({ id: automationRuns.id });
    if (inserted.length === 0) {
      // A concurrent run won the dedupe or one-active-per-agent index.
      result.skipped++;
      continue;
    }

    if (statusChangesApply(mode)) {
      try {
        await applyStatusChanges(item.agentId, walked.statusChanges, mode);
      } catch (err) {
        console.error("automation enrollment: status change failed", automation.key, item.agentId, err);
      }
    }

    result.enrolled++;
    result.statuses[status] = (result.statuses[status] ?? 0) + 1;
    slots--;
    if (status === "awaiting_approval") {
      approvalCount++;
      firstApprovalLabel ??= agent.name || item.label;
    }
    if (status === "handed_off") {
      await pushHandoff(automation, context, reason ?? "Handoff");
    }
  }

  if (approvalCount > 0) {
    result.firstApprovalLabel = firstApprovalLabel;
    try {
      await notifyAutomationApprovals(approvalCount, firstApprovalLabel ?? "Automation follow-up");
    } catch (err) {
      console.error("automation approval push failed", automation.key, err);
    }
  }
  return result;
}

/**
 * Dispatches due runs:
 * - `scheduled`: checkSend → queue the stored pending send → trace sent →
 *   walk from the send node's `next` and park on the next stop.
 * - `waiting`: walk from the wait node's `next` and park on the next stop.
 *
 * Each run is claimed with a conditional lease (scheduled_for pushed 2 min
 * out) before doing any work, so the bridge poll and the cron cannot send the
 * same run twice; a crashed pass's lease simply expires.
 */
export async function dispatchDueRuns(
  now: Date = new Date(),
  limit = 10
): Promise<DispatchRunsResult> {
  const result: DispatchRunsResult = {
    checked: 0,
    sent: 0,
    cancelled: 0,
    failed: 0,
    waiting: 0,
    scheduled: 0,
    rescheduled: 0,
    approvals: 0,
  };
  const due = await db
    .select({ id: automationRuns.id })
    .from(automationRuns)
    .where(
      and(
        inArray(automationRuns.status, ["scheduled", "waiting"]),
        lte(automationRuns.scheduledFor, now)
      )
    )
    .orderBy(asc(automationRuns.scheduledFor))
    .limit(Math.max(1, Math.min(50, limit)));
  if (due.length === 0) return result;

  const rows = await db
    .select({ run: automationRuns, automation: automations, spec: automationVersions.spec })
    .from(automationRuns)
    .innerJoin(automations, eq(automations.id, automationRuns.automationId))
    .leftJoin(automationVersions, eq(automationVersions.id, automationRuns.versionId))
    .where(
      and(
        inArray(automationRuns.id, due.map((row) => row.id)),
        eq(automations.kind, "follow_up")
      )
    );
  const rowById = new Map(rows.map((row) => [row.run.id, row]));
  const orderedRows = due.map((row) => rowById.get(row.id)).filter((row): row is NonNullable<typeof row> => !!row);
  if (orderedRows.length === 0) return result;

  const agentIds = [...new Set(orderedRows.map((row) => row.run.agentId))];
  const listingIds = [
    ...new Set(
      orderedRows
        .map((row) => row.run.listingId)
        .filter((id): id is string => typeof id === "string" && id.length > 0)
    ),
  ];
  const lineIds = [
    ...new Set(
      orderedRows
        .map((row) => row.run.lineId)
        .filter((id): id is string => typeof id === "string" && id.length > 0)
    ),
  ];
  const [{ agentsById, listingsById }, lineRows] = await Promise.all([
    loadRenderRows(agentIds, listingIds),
    lineIds.length
      ? db.select(LINE_WINDOW_COLUMNS).from(imessageLines).where(inArray(imessageLines.id, lineIds))
      : Promise.resolve([] as LineRow[]),
  ]);
  const linesById = new Map(lineRows.map((line) => [line.id, line]));
  let approvalCount = 0;
  let firstApprovalLabel: string | null = null;

  async function finishRun(
    run: AutomationRun,
    patch: {
      status: AutomationRunStatus;
      cursor?: string | null;
      pending?: PendingSend | null;
      scheduledFor?: Date | null;
      reason?: string | null;
      outboxIds?: string[];
      trace: TraceEntry[];
      automationKey: string;
    }
  ): Promise<void> {
    const terminal = !(ACTIVE_AUTOMATION_RUN_STATUSES as readonly string[]).includes(patch.status);
    await db
      .update(automationRuns)
      .set({
        status: patch.status,
        cursor: patch.cursor !== undefined ? patch.cursor : run.cursor,
        pending:
          patch.pending !== undefined
            ? patch.pending
              ? (patch.pending as unknown as Record<string, unknown>)
              : null
            : run.pending,
        scheduledFor: patch.scheduledFor !== undefined ? patch.scheduledFor : null,
        reason: patch.reason ?? null,
        outboxIds: patch.outboxIds ?? readTraceIds(run),
        trace: patch.trace,
        updatedAt: now,
        finishedAt: terminal ? now : null,
      })
      .where(eq(automationRuns.id, run.id));
    if (terminal && (patch.status === "cancelled" || patch.status === "failed")) {
      try {
        await cancelPendingOutbox(run.id, patch.reason ?? "The automation run ended.");
      } catch (err) {
        console.error("automation dispatch: cancelling pending rows failed", run.id, err);
      }
    }
  }

  async function parkFromNode(args: {
    run: AutomationRun;
    automation: Automation;
    spec: AutomationSpec;
    fromNode: string;
    trace: TraceEntry[];
    outboxIds: string[];
    context: RunContext;
  }): Promise<void> {
    const { run, automation, spec, context } = args;
    let walked;
    try {
      walked = walk(spec, args.fromNode, context.facts, now);
    } catch (err) {
      const message = err instanceof Error ? err.message : "The graph walk failed.";
      result.failed++;
      await finishRun(run, {
        status: "failed",
        cursor: run.cursor,
        pending: null,
        reason: message,
        outboxIds: args.outboxIds,
        trace: [...args.trace, traceEntry(run.cursor, "error", now, message)],
        automationKey: automation.key,
      });
      return;
    }

    const fullTrace = [...args.trace, ...walked.trace];
    if (statusChangesApply(automation.mode)) {
      try {
        await applyStatusChanges(run.agentId, walked.statusChanges, automation.mode);
      } catch (err) {
        console.error("automation dispatch: status change failed", automation.key, run.id, err);
      }
    }

    const stop = walked.stop;
    if (stop.kind === "end") {
      await finishRun(run, {
        status: "done",
        cursor: null,
        pending: null,
        scheduledFor: null,
        reason: null,
        outboxIds: args.outboxIds,
        trace: [...fullTrace, traceEntry(stop.node, "end", now, "done")],
        automationKey: automation.key,
      });
      return;
    }
    if (stop.kind === "handoff") {
      await finishRun(run, {
        status: "handed_off",
        cursor: stop.node,
        pending: null,
        scheduledFor: null,
        reason: stop.reason,
        outboxIds: args.outboxIds,
        trace: [...fullTrace, traceEntry(stop.node, "end", now, `handed off: ${stop.reason}`)],
        automationKey: automation.key,
      });
      await pushHandoff(automation, context, stop.reason);
      return;
    }
    if (stop.kind === "choose") {
      result.failed++;
      const message = "Choose nodes are only valid in first_reply automations.";
      await finishRun(run, {
        status: "failed",
        cursor: stop.node,
        pending: null,
        scheduledFor: null,
        reason: message,
        outboxIds: args.outboxIds,
        trace: [...fullTrace, traceEntry(stop.node, "error", now, message)],
        automationKey: automation.key,
      });
      return;
    }
    if (stop.kind === "wait") {
      const line = run.lineId ? linesById.get(run.lineId) ?? null : null;
      const scheduledFor = scheduleForWait(now, stop.ms, line);
      result.waiting++;
      await finishRun(run, {
        status: "waiting",
        cursor: stop.node,
        pending: null,
        scheduledFor,
        reason: null,
        outboxIds: args.outboxIds,
        trace: [...fullTrace, traceEntry(stop.node, "waited", now, scheduledFor.toISOString())],
        automationKey: automation.key,
      });
      return;
    }

    // send stop: render (or use fresh render) and park according to the
    // automation's current mode.
    const node = spec.nodes[stop.node];
    if (!node || node.type !== "send") {
      result.failed++;
      await finishRun(run, {
        status: "failed",
        cursor: stop.node,
        pending: null,
        reason: `No send node "${stop.node}"`,
        outboxIds: args.outboxIds,
        trace: [...fullTrace, traceEntry(stop.node, "error", now, "send node missing")],
        automationKey: automation.key,
      });
      return;
    }
    const agent = agentsById.get(run.agentId);
    if (!agent) {
      result.failed++;
      await finishRun(run, {
        status: "failed",
        cursor: stop.node,
        pending: null,
        reason: "The agent is gone.",
        outboxIds: args.outboxIds,
        trace: [...fullTrace, traceEntry(stop.node, "error", now, "agent missing")],
        automationKey: automation.key,
      });
      return;
    }
    const listing = run.listingId ? listingsById.get(run.listingId) ?? null : null;
    const rendered = await renderSend(node, context, agent, listing, stop.node);
    if ("error" in rendered) {
      result.failed++;
      await finishRun(run, {
        status: "failed",
        cursor: stop.node,
        pending: null,
        reason: rendered.error,
        outboxIds: args.outboxIds,
        trace: [...fullTrace, traceEntry(stop.node, "error", now, rendered.error)],
        automationKey: automation.key,
      });
      return;
    }

    if (automation.mode === "shadow") {
      await finishRun(run, {
        status: "shadow",
        cursor: stop.node,
        pending: rendered,
        scheduledFor: null,
        reason: null,
        outboxIds: args.outboxIds,
        trace: [...fullTrace, traceEntry(stop.node, "rendered", now, "shadow")],
        automationKey: automation.key,
      });
      return;
    }
    if (automation.mode === "approve") {
      result.approvals++;
      approvalCount++;
      firstApprovalLabel ??= agent.name || context.label || "Automation follow-up";
      await finishRun(run, {
        status: "awaiting_approval",
        cursor: stop.node,
        pending: rendered,
        scheduledFor: null,
        reason: null,
        outboxIds: args.outboxIds,
        trace: [...fullTrace, traceEntry(stop.node, "rendered", now, "awaiting approval")],
        automationKey: automation.key,
      });
      return;
    }
    if (automation.mode === "live") {
      const line = run.lineId ? linesById.get(run.lineId) ?? null : null;
      const scheduledFor = line ? scheduleForSend(now, line) : now;
      result.scheduled++;
      await finishRun(run, {
        status: "scheduled",
        cursor: stop.node,
        pending: rendered,
        scheduledFor,
        reason: null,
        outboxIds: args.outboxIds,
        trace: [...fullTrace, traceEntry(stop.node, "rendered", now, "scheduled")],
        automationKey: automation.key,
      });
      return;
    }
    // off (or an unknown mode): a run parked here cannot send.
    result.cancelled++;
    await finishRun(run, {
      status: "cancelled",
      cursor: stop.node,
      pending: null,
      scheduledFor: null,
      reason: "The automation is no longer live or approving.",
      outboxIds: args.outboxIds,
      trace: [...fullTrace, traceEntry(stop.node, "skip", now, "automation off")],
      automationKey: automation.key,
    });
  }

  for (const { run, automation, spec: rawSpec } of orderedRows) {
    const claimed = await db
      .update(automationRuns)
      .set({ scheduledFor: new Date(now.getTime() + LEASE_MS) })
      .where(
        and(
          eq(automationRuns.id, run.id),
          eq(automationRuns.status, run.status),
          lte(automationRuns.scheduledFor, now)
        )
      )
      .returning({ id: automationRuns.id });
    if (claimed.length === 0) continue;
    result.checked++;

    const parsed = parseSpec(rawSpec);
    if (!parsed.ok) {
      result.failed++;
      const trace = [
        ...readTrace(run.trace),
        traceEntry(run.cursor, "error", now, "The automation spec could not be parsed."),
      ];
      await db
        .update(automationRuns)
        .set({
          status: "failed",
          reason: "The automation spec could not be parsed.",
          trace,
          updatedAt: now,
          finishedAt: now,
        })
        .where(eq(automationRuns.id, run.id));
      continue;
    }
    const spec = parsed.spec;
    const context = parseRunContext(run.context);
    const outboxIds = readTraceIds(run);

    if (run.status === "scheduled") {
      const guard = await checkSend(run, now);
      if (!guard.ok) {
        if (guard.retryAt && guard.retryAt.getTime() > now.getTime()) {
          await db
            .update(automationRuns)
            .set({ scheduledFor: guard.retryAt, updatedAt: now })
            .where(eq(automationRuns.id, run.id));
          result.rescheduled++;
          continue;
        }
        result.cancelled++;
        await finishRun(run, {
          status: "cancelled",
          cursor: run.cursor,
          scheduledFor: null,
          reason: guard.reason,
          outboxIds,
          trace: [...readTrace(run.trace), traceEntry(run.cursor, "skip", now, guard.reason)],
          automationKey: automation.key,
        });
        continue;
      }

      const pending = parsePendingSend(run.pending);
      const sendNode = pending ? spec.nodes[pending.node] : undefined;
      if (!pending || !sendNode || sendNode.type !== "send") {
        result.failed++;
        await finishRun(run, {
          status: "failed",
          cursor: run.cursor,
          pending: null,
          reason: "The run has no rendered send to send.",
          outboxIds,
          trace: [...readTrace(run.trace), traceEntry(run.cursor, "error", now, "no pending send")],
          automationKey: automation.key,
        });
        continue;
      }

      const queued = await queuePendingSend(run, pending);
      if (!queued.ok) {
        result.failed++;
        await finishRun(run, {
          status: "failed",
          cursor: pending.node,
          pending: null,
          reason: queued.error,
          outboxIds,
          trace: [...readTrace(run.trace), traceEntry(pending.node, "error", now, queued.error)],
          automationKey: automation.key,
        });
        continue;
      }
      result.sent++;
      const nextOutboxIds = [...outboxIds, queued.outboxId];
      const traceAfterSend = [...readTrace(run.trace), traceEntry(pending.node, "sent", now)];
      await parkFromNode({
        run: { ...run, outboxIds: nextOutboxIds },
        automation,
        spec,
        fromNode: sendNode.next,
        trace: traceAfterSend,
        outboxIds: nextOutboxIds,
        context,
      });
      continue;
    }

    // waiting run: resume from the wait node's next.
    const waitNode = run.cursor ? spec.nodes[run.cursor] : undefined;
    if (!waitNode || waitNode.type !== "wait") {
      result.failed++;
      await finishRun(run, {
        status: "failed",
        cursor: run.cursor,
        pending: null,
        reason: "The run is parked on a missing wait node.",
        outboxIds,
        trace: [...readTrace(run.trace), traceEntry(run.cursor, "error", now, "wait node missing")],
        automationKey: automation.key,
      });
      continue;
    }
    await parkFromNode({
      run,
      automation,
      spec,
      fromNode: waitNode.next,
      trace: readTrace(run.trace),
      outboxIds,
      context,
    });
  }

  if (approvalCount > 0) {
    try {
      await notifyAutomationApprovals(approvalCount, firstApprovalLabel ?? "Automation follow-up");
    } catch (err) {
      console.error("automation approval push failed", err);
    }
  }
  return result;
}

/** Lukas approves a prepared send: scheduled 1–4 min out, window-clamped. */
export async function approveRun(id: string): Promise<{ error?: string }> {
  const [run] = await db.select().from(automationRuns).where(eq(automationRuns.id, id)).limit(1);
  if (!run) return { error: "That follow-up is gone." };
  if (run.status !== "awaiting_approval") return { error: "That follow-up isn't waiting for approval." };
  if (!run.lineId) return { error: "That follow-up has no sending line." };
  const pending = parsePendingSend(run.pending);
  if (!pending) return { error: "That follow-up has no rendered messages." };

  const [automation] = await db
    .select({ mode: automations.mode })
    .from(automations)
    .where(eq(automations.id, run.automationId))
    .limit(1);
  if (!automation || (automation.mode !== "approve" && automation.mode !== "live")) {
    return { error: "The automation is off or in shadow mode." };
  }
  const [line] = await db
    .select(LINE_WINDOW_COLUMNS)
    .from(imessageLines)
    .where(eq(imessageLines.id, run.lineId))
    .limit(1);
  if (!line) return { error: "That sending line is gone." };

  const now = new Date();
  const scheduledFor = scheduleForSend(now, line);
  const trace = [...readTrace(run.trace), traceEntry(run.cursor ?? pending.node, "approved", now)];
  const updated = await db
    .update(automationRuns)
    .set({ status: "scheduled", scheduledFor, trace, updatedAt: now, finishedAt: null })
    .where(and(eq(automationRuns.id, run.id), eq(automationRuns.status, "awaiting_approval")))
    .returning({ id: automationRuns.id });
  if (updated.length === 0) return { error: "That follow-up was already handled." };
  return {};
}

/** Lukas dismisses a prepared send: dismissed, finished. */
export async function dismissRun(id: string): Promise<{ error?: string }> {
  const [run] = await db.select().from(automationRuns).where(eq(automationRuns.id, id)).limit(1);
  if (!run) return { error: "That follow-up is gone." };
  if (run.status !== "awaiting_approval") return { error: "That follow-up isn't waiting for approval." };
  const now = new Date();
  const trace = [...readTrace(run.trace), traceEntry(run.cursor, "skip", now, "Dismissed by Lukas.")];
  const updated = await db
    .update(automationRuns)
    .set({ status: "dismissed", reason: "Dismissed by Lukas.", trace, updatedAt: now, finishedAt: now })
    .where(and(eq(automationRuns.id, run.id), eq(automationRuns.status, "awaiting_approval")))
    .returning({ id: automationRuns.id });
  if (updated.length === 0) return { error: "That follow-up was already handled." };
  return {};
}

/** Approvals older than 72 hours expire (facts went stale). */
export async function expireStaleApprovals(now: Date = new Date()): Promise<ExpireApprovalsResult> {
  const cutoff = new Date(now.getTime() - APPROVAL_TTL_MS);
  const reason = "Approval expired after 72 hours.";
  const expired = await db
    .update(automationRuns)
    .set({
      status: "expired",
      reason,
      updatedAt: now,
      finishedAt: now,
      trace: sql`${automationRuns.trace} || jsonb_build_array(jsonb_build_object('node', coalesce(${automationRuns.cursor}, ''), 'at', ${now.toISOString()}, 'outcome', 'skip', 'note', ${reason}))`,
    })
    .where(and(eq(automationRuns.status, "awaiting_approval"), lt(automationRuns.updatedAt, cutoff)))
    .returning({ id: automationRuns.id });
  return { expired: expired.length };
}

/**
 * Any inbound text ends the agent's active automation runs for this line +
 * handle (status `replied`) and cancels their still-pending outbox rows. The
 * conversation is Lukas's from then on. Called best-effort by inbound ingest.
 */
export async function endRunsOnInbound(lineId: string, handle: string): Promise<InboundEndResult> {
  const now = new Date();
  const active = await db
    .select({ id: automationRuns.id })
    .from(automationRuns)
    .where(
      and(
        eq(automationRuns.lineId, lineId),
        eq(automationRuns.handle, handle),
        inArray(automationRuns.status, [...ACTIVE_AUTOMATION_RUN_STATUSES])
      )
    );
  if (active.length === 0) return { ended: 0, cancelled: 0 };
  const ids = active.map((row) => row.id);
  const note = "Agent replied.";
  const ended = await db
    .update(automationRuns)
    .set({
      status: "replied",
      reason: note,
      updatedAt: now,
      finishedAt: now,
      trace: sql`${automationRuns.trace} || jsonb_build_array(jsonb_build_object('node', coalesce(${automationRuns.cursor}, ''), 'at', ${now.toISOString()}, 'outcome', 'end', 'note', ${note}))`,
    })
    .where(
      and(
        inArray(automationRuns.id, ids),
        inArray(automationRuns.status, [...ACTIVE_AUTOMATION_RUN_STATUSES])
      )
    )
    .returning({ id: automationRuns.id });
  const cancelled = await db
    .update(imessageOutbox)
    .set({ status: "cancelled", error: note })
    .where(
      and(inArray(imessageOutbox.automationRunId, ids), eq(imessageOutbox.status, "pending"))
    )
    .returning({ id: imessageOutbox.id });
  return { ended: ended.length, cancelled: cancelled.length };
}
