import { and, asc, desc, eq, gte, inArray, sql } from "drizzle-orm";
import { db } from "@/db";
import {
  agents,
  automationRuns,
  automations,
  automationVersions,
  imessageLines,
  imessageOutbox,
  listings,
  markets,
  messagePresets,
  replyRuns,
  type AutomationKind,
  type AutomationMode,
} from "@/db/schema";
import { BASE_FACTS } from "@/lib/automations/facts";
import { getSource } from "@/lib/automations/sources";
import {
  parseSpec,
  type AutomationSpec,
  type FactDef,
  type ParamDef,
  type SimulateItem,
  type SimulateResult,
  type TraceEntry,
} from "@/lib/automations/spec";
import { specToYaml } from "@/lib/automations/text";

/**
 * Reads for the Automations dashboard (`app/automations/**`). SELECT-only;
 * everything is batched (one query per list, aggregate counts in SQL) because
 * the Neon transfer quota is tight and the run tables grow.
 */

export type { SimulateItem, SimulateResult };

export interface LegacySwitch {
  market: string;
  label: string;
  state: string;
  href: string;
}

export interface AutomationListItem {
  key: string;
  name: string;
  description: string | null;
  mode: AutomationMode;
  kind: AutomationKind;
  engineActive: boolean;
  legacySwitches: LegacySwitch[];
  source: string | null;
  version: number | null;
  counts: { awaitingApproval: number; scheduled: number; waiting: number; sent7d: number; replied7d: number };
}

export interface RunRow {
  id: string;
  automationKey: string;
  automationName: string;
  agentId: string;
  agentName: string;
  marketKey: string | null;
  handle: string;
  status: string;
  cursor: string | null;
  label: string;
  scheduledFor: string | null;
  createdAt: string;
  finishedAt: string | null;
  reason: string | null;
  parts: string[] | null;
  feed: string | null;
  trace: TraceEntry[];
  inboxHref: string | null; // /inbox?line=…&h=…
}

export interface AutomationDetail {
  key: string;
  name: string;
  description: string | null;
  mode: AutomationMode;
  kind: AutomationKind;
  engineActive: boolean;
  legacySwitches: LegacySwitch[];
  current: {
    id: string;
    version: number;
    createdAt: string;
    createdBy: string;
    note: string | null;
    spec: AutomationSpec;
    yaml: string;
  } | null;
  versions: { id: string; version: number; createdAt: string; createdBy: string; note: string | null }[];
  source: { key: string; label: string; description: string; facts: FactDef[]; params: ParamDef[] } | null;
  baseFacts: FactDef[];
  approvals: RunRow[]; // awaiting_approval, oldest first
  recentRuns: RunRow[]; // last 100, newest first
}

// Only the columns a run card needs — never context (render extras can be big)
// or outbox ids. `label`/market are pulled out of the jsonb in SQL.
const runColumns = {
  id: automationRuns.id,
  automationKey: automations.key,
  automationName: automations.name,
  agentId: automationRuns.agentId,
  agentName: agents.name,
  lineId: automationRuns.lineId,
  lineMarketKey: imessageLines.marketKey,
  factsMarket: sql<string | null>`${automationRuns.context}->'facts'->>'market'`,
  handle: automationRuns.handle,
  status: automationRuns.status,
  cursor: automationRuns.cursor,
  contextLabel: sql<string | null>`${automationRuns.context}->>'label'`,
  scheduledFor: automationRuns.scheduledFor,
  createdAt: automationRuns.createdAt,
  finishedAt: automationRuns.finishedAt,
  reason: automationRuns.reason,
  pending: automationRuns.pending,
  trace: automationRuns.trace,
};

interface RawRun {
  id: string;
  automationKey: string;
  automationName: string;
  agentId: string;
  agentName: string | null;
  lineId: string | null;
  lineMarketKey: string | null;
  factsMarket: string | null;
  handle: string;
  status: string;
  cursor: string | null;
  contextLabel: string | null;
  scheduledFor: Date | null;
  createdAt: Date;
  finishedAt: Date | null;
  reason: string | null;
  pending: Record<string, unknown> | null;
  trace: unknown;
}

function inboxHref(lineId: string | null, handle: string): string | null {
  // Same format as lib/autoReply/dispatch.ts inboxUrl().
  return lineId ? `/inbox?line=${encodeURIComponent(lineId)}&h=${encodeURIComponent(handle)}` : null;
}

function toRunRow(r: RawRun): RunRow {
  const pending = r.pending;
  const rawParts = pending && Array.isArray(pending.parts) ? pending.parts : null;
  const parts = rawParts ? rawParts.filter((p): p is string => typeof p === "string") : null;
  const feed = pending && typeof pending.feed === "string" ? pending.feed : null;
  const trace: TraceEntry[] = Array.isArray(r.trace) ? (r.trace as TraceEntry[]) : [];
  const iso = (d: Date | null) => (d ? d.toISOString() : null);
  return {
    id: r.id,
    automationKey: r.automationKey,
    automationName: r.automationName,
    agentId: r.agentId,
    agentName: r.agentName ?? r.handle,
    marketKey: r.lineMarketKey ?? r.factsMarket ?? null,
    handle: r.handle,
    status: r.status,
    cursor: r.cursor,
    label: r.contextLabel ?? "",
    scheduledFor: iso(r.scheduledFor),
    createdAt: r.createdAt.toISOString(),
    finishedAt: iso(r.finishedAt),
    reason: r.reason,
    parts,
    feed,
    trace,
    inboxHref: inboxHref(r.lineId, r.handle),
  };
}

async function queryRuns(
  filter: { automationId?: string; status?: string },
  order: "asc" | "desc",
  limit?: number
): Promise<RunRow[]> {
  const conditions = [];
  if (filter.automationId) conditions.push(eq(automationRuns.automationId, filter.automationId));
  if (filter.status) conditions.push(eq(automationRuns.status, filter.status));

  let query = db
    .select(runColumns)
    .from(automationRuns)
    .innerJoin(automations, eq(automations.id, automationRuns.automationId))
    .leftJoin(agents, eq(agents.id, automationRuns.agentId))
    .leftJoin(imessageLines, eq(imessageLines.id, automationRuns.lineId))
    .where(conditions.length > 0 ? and(...conditions) : undefined)
    .orderBy(order === "asc" ? asc(automationRuns.createdAt) : desc(automationRuns.createdAt))
    .$dynamic();
  if (limit != null) query = query.limit(limit);
  const rows = (await query) as RawRun[];
  return rows.map(toRunRow);
}

/**
 * Phase 2 recent runs: the last 100 auto_cold outbox rows, shown on the
 * cold_outreach automation. Only the columns a run card needs are selected.
 */
async function queryColdOutreachRuns(automationKey: string, automationName: string): Promise<RunRow[]> {
  const rows = await db
    .select({
      id: imessageOutbox.id,
      lineId: imessageOutbox.lineId,
      agentId: imessageOutbox.agentId,
      handle: imessageOutbox.recipientPhone,
      status: imessageOutbox.status,
      parts: imessageOutbox.parts,
      error: imessageOutbox.error,
      createdAt: imessageOutbox.createdAt,
      sentAt: imessageOutbox.sentAt,
      presetName: messagePresets.name,
      address: listings.address,
      agentName: agents.name,
      lineMarketKey: imessageLines.marketKey,
    })
    .from(imessageOutbox)
    .leftJoin(agents, eq(agents.id, imessageOutbox.agentId))
    .leftJoin(listings, eq(listings.id, imessageOutbox.listingId))
    .leftJoin(messagePresets, eq(messagePresets.id, imessageOutbox.presetId))
    .leftJoin(imessageLines, eq(imessageLines.id, imessageOutbox.lineId))
    .where(eq(imessageOutbox.kind, "auto_cold"))
    .orderBy(desc(imessageOutbox.createdAt))
    .limit(100);

  return rows.map((r) => ({
    id: r.id,
    automationKey,
    automationName,
    agentId: r.agentId ?? "",
    agentName: r.agentName ?? r.handle,
    marketKey: r.lineMarketKey ?? null,
    handle: r.handle,
    status: r.status,
    cursor: null,
    label: [r.presetName, r.address].filter((x): x is string => !!x).join(" · "),
    scheduledFor: null,
    createdAt: r.createdAt.toISOString(),
    finishedAt: r.sentAt ? r.sentAt.toISOString() : null,
    reason: r.error ?? null,
    parts: r.parts ?? null,
    feed: null,
    trace: [] as TraceEntry[],
    inboxHref: inboxHref(r.lineId, r.handle),
  }));
}

function chosenTextSteps(candidates: unknown, chosenIndex: number | null): string[] | null {
  if (chosenIndex == null || !Array.isArray(candidates)) return null;
  const chosen = candidates[chosenIndex] as { steps?: unknown } | undefined;
  if (!chosen || !Array.isArray(chosen.steps)) return null;
  const texts: string[] = [];
  for (const step of chosen.steps) {
    if (!step || typeof step !== "object") continue;
    const value = step as { type?: unknown; text?: unknown };
    if (value.type === "text" && typeof value.text === "string") texts.push(value.text);
  }
  return texts.length > 0 ? texts : null;
}

/**
 * Phase 2 recent runs: the last 100 reply_runs, shown on the first_reply
 * automation. Label is the intent Gemini read; parts are the chosen
 * candidate's text steps.
 */
async function queryFirstReplyRuns(automationKey: string, automationName: string): Promise<RunRow[]> {
  const rows = await db
    .select({
      id: replyRuns.id,
      lineId: replyRuns.lineId,
      agentId: replyRuns.agentId,
      handle: replyRuns.handle,
      status: replyRuns.status,
      read: replyRuns.read,
      candidates: replyRuns.candidates,
      chosenIndex: replyRuns.chosenIndex,
      scheduledFor: replyRuns.scheduledFor,
      createdAt: replyRuns.createdAt,
      decidedAt: replyRuns.decidedAt,
      aiReason: replyRuns.aiReason,
      flagReason: replyRuns.flagReason,
      agentName: agents.name,
      lineMarketKey: imessageLines.marketKey,
    })
    .from(replyRuns)
    .leftJoin(agents, eq(agents.id, replyRuns.agentId))
    .leftJoin(imessageLines, eq(imessageLines.id, replyRuns.lineId))
    .orderBy(desc(replyRuns.createdAt))
    .limit(100);

  return rows.map((r) => {
    const read = r.read && typeof r.read === "object" ? (r.read as Record<string, unknown>) : null;
    const intent = typeof read?.intent === "string" ? read.intent : "";
    return {
      id: r.id,
      automationKey,
      automationName,
      agentId: r.agentId ?? "",
      agentName: r.agentName ?? r.handle,
      marketKey: r.lineMarketKey ?? null,
      handle: r.handle,
      status: r.status,
      cursor: null,
      label: intent,
      scheduledFor: r.scheduledFor ? r.scheduledFor.toISOString() : null,
      createdAt: r.createdAt.toISOString(),
      finishedAt: r.decidedAt ? r.decidedAt.toISOString() : null,
      reason: r.flagReason ?? r.aiReason ?? null,
      parts: chosenTextSteps(r.candidates, r.chosenIndex),
      feed: null,
      trace: [] as TraceEntry[],
      inboxHref: inboxHref(r.lineId, r.handle),
    };
  });
}

/**
 * Where the legacy on/off switch for an automation's kind actually lives:
 * per imessage_lines row (auto_send) for cold_outreach, per market
 * (markets.auto_reply_mode) for first_reply. Read-only; the UI links out.
 */
async function loadLegacySwitches(kind: AutomationKind): Promise<LegacySwitch[]> {
  if (kind === "cold_outreach") {
    const lines = await db
      .select({
        id: imessageLines.id,
        marketKey: imessageLines.marketKey,
        label: imessageLines.label,
        phone: imessageLines.phone,
        autoSend: imessageLines.autoSend,
        pausedReason: imessageLines.pausedReason,
      })
      .from(imessageLines)
      .orderBy(asc(imessageLines.phone));
    return lines.map((line) => ({
      market: line.marketKey ?? line.id,
      label: line.label?.trim() || line.phone,
      state: `auto-send ${line.autoSend ? "on" : "off"}${line.pausedReason ? ` · paused: ${line.pausedReason}` : ""}`,
      href: line.marketKey ? `/markets/${line.marketKey}` : "/markets",
    }));
  }
  if (kind === "first_reply") {
    const rows = await db
      .select({ key: markets.key, label: markets.label, mode: markets.autoReplyMode })
      .from(markets)
      .orderBy(asc(markets.sortOrder), asc(markets.label));
    return rows.map((market) => ({
      market: market.key,
      label: market.label,
      state: `auto-reply ${market.mode}`,
      href: "/auto-replies",
    }));
  }
  return [];
}

type Counts = AutomationListItem["counts"];

function emptyCounts(): Counts {
  return { awaitingApproval: 0, scheduled: 0, waiting: 0, sent7d: 0, replied7d: 0 };
}

/**
 * Per-automation counts in two aggregate queries: active statuses from a
 * GROUP BY, and the last-7-days figures from the run's trace/status. A run
 * counts as sent in the last 7 days when its trace has a `sent` entry in that
 * window; replied when it finished as `replied` in it.
 */
async function loadCounts(ids: string[]): Promise<Map<string, Counts>> {
  const map = new Map<string, Counts>(ids.map((id) => [id, emptyCounts()]));
  if (ids.length === 0) return map;

  const since = new Date(Date.now() - 7 * 24 * 60 * 60 * 1000);
  const sinceIso = since.toISOString();

  const [active, weekly] = await Promise.all([
    db
      .select({
        automationId: automationRuns.automationId,
        status: automationRuns.status,
        count: sql<number>`count(*)::int`,
      })
      .from(automationRuns)
      .where(
        and(
          inArray(automationRuns.automationId, ids),
          inArray(automationRuns.status, ["awaiting_approval", "scheduled", "waiting"])
        )
      )
      .groupBy(automationRuns.automationId, automationRuns.status),
    db
      .select({
        automationId: automationRuns.automationId,
        sent7d: sql<number>`(count(*) filter (where exists (
          select 1 from jsonb_array_elements(${automationRuns.trace}) as entry
          where entry->>'outcome' = 'sent'
            and (entry->>'at')::timestamptz >= ${sinceIso}::timestamptz
        )))::int`,
        replied7d: sql<number>`(count(*) filter (where
          ${automationRuns.status} = 'replied'
          and coalesce(${automationRuns.finishedAt}, ${automationRuns.updatedAt}) >= ${since}
        ))::int`,
      })
      .from(automationRuns)
      .where(and(inArray(automationRuns.automationId, ids), gte(automationRuns.updatedAt, since)))
      .groupBy(automationRuns.automationId),
  ]);

  for (const row of active) {
    const counts = map.get(row.automationId);
    if (!counts) continue;
    if (row.status === "awaiting_approval") counts.awaitingApproval = row.count;
    else if (row.status === "scheduled") counts.scheduled = row.count;
    else if (row.status === "waiting") counts.waiting = row.count;
  }
  for (const row of weekly) {
    const counts = map.get(row.automationId);
    if (!counts) continue;
    counts.sent7d = row.sent7d;
    counts.replied7d = row.replied7d;
  }
  return map;
}

export async function getAutomationsOverview(): Promise<{
  automations: AutomationListItem[];
  approvals: RunRow[];
}> {
  const rows = await db
    .select({
      id: automations.id,
      key: automations.key,
      name: automations.name,
      description: automations.description,
      mode: automations.mode,
      kind: automations.kind,
      engineActive: automations.engineActive,
      version: automationVersions.version,
      source: sql<string | null>`${automationVersions.spec}->'trigger'->>'source'`,
    })
    .from(automations)
    .leftJoin(automationVersions, eq(automationVersions.id, automations.currentVersionId))
    .orderBy(asc(automations.createdAt), asc(automations.key));

  const ids = rows.map((r) => r.id);
  const kinds = new Set(rows.map((r) => r.kind as AutomationKind));
  const [counts, approvals, coldSwitches, replySwitches] = await Promise.all([
    loadCounts(ids),
    queryRuns({ status: "awaiting_approval" }, "asc"),
    kinds.has("cold_outreach") ? loadLegacySwitches("cold_outreach") : Promise.resolve([] as LegacySwitch[]),
    kinds.has("first_reply") ? loadLegacySwitches("first_reply") : Promise.resolve([] as LegacySwitch[]),
  ]);

  const items: AutomationListItem[] = rows.map((r) => {
    const kind = (r.kind as AutomationKind) ?? "follow_up";
    return {
      key: r.key,
      name: r.name,
      description: r.description,
      mode: r.mode as AutomationMode,
      kind,
      engineActive: r.engineActive,
      legacySwitches:
        kind === "cold_outreach" ? coldSwitches : kind === "first_reply" ? replySwitches : [],
      source: r.source,
      version: r.version ?? null,
      counts: counts.get(r.id) ?? emptyCounts(),
    };
  });

  return { automations: items, approvals };
}

export async function getAutomationDetail(key: string): Promise<AutomationDetail | null> {
  const [row] = await db
    .select({
      id: automations.id,
      key: automations.key,
      name: automations.name,
      description: automations.description,
      mode: automations.mode,
      kind: automations.kind,
      engineActive: automations.engineActive,
      currentVersionId: automations.currentVersionId,
    })
    .from(automations)
    .where(eq(automations.key, key))
    .limit(1);
  if (!row) return null;
  const kind = (row.kind as AutomationKind) ?? "follow_up";

  const recentRunsPromise =
    kind === "cold_outreach"
      ? queryColdOutreachRuns(row.key, row.name)
      : kind === "first_reply"
        ? queryFirstReplyRuns(row.key, row.name)
        : queryRuns({ automationId: row.id }, "desc", 100);

  const [versionRows, currentRows, approvals, recentRuns, legacySwitches] = await Promise.all([
    db
      .select({
        id: automationVersions.id,
        version: automationVersions.version,
        createdAt: automationVersions.createdAt,
        createdBy: automationVersions.createdBy,
        note: automationVersions.note,
      })
      .from(automationVersions)
      .where(eq(automationVersions.automationId, row.id))
      .orderBy(desc(automationVersions.version)),
    row.currentVersionId
      ? db
          .select({
            id: automationVersions.id,
            version: automationVersions.version,
            createdAt: automationVersions.createdAt,
            createdBy: automationVersions.createdBy,
            note: automationVersions.note,
            spec: automationVersions.spec,
          })
          .from(automationVersions)
          .where(eq(automationVersions.id, row.currentVersionId))
          .limit(1)
      : Promise.resolve([]),
    queryRuns({ automationId: row.id, status: "awaiting_approval" }, "asc"),
    recentRunsPromise,
    loadLegacySwitches(kind),
  ]);

  const cur = currentRows[0];
  let current: AutomationDetail["current"] = null;
  let specForSource: AutomationSpec | null = null;
  if (cur) {
    const parsed = parseSpec(cur.spec);
    const spec = parsed.ok ? parsed.spec : (cur.spec as unknown as AutomationSpec);
    specForSource = spec;
    current = {
      id: cur.id,
      version: cur.version,
      createdAt: cur.createdAt.toISOString(),
      createdBy: cur.createdBy,
      note: cur.note,
      spec,
      yaml: specToYaml(spec),
    };
  }

  const src = specForSource ? getSource(specForSource.trigger.source) : undefined;
  const source: AutomationDetail["source"] = src
    ? { key: src.key, label: src.label, description: src.description, facts: src.facts, params: src.params }
    : null;

  return {
    key: row.key,
    name: row.name,
    description: row.description,
    mode: row.mode as AutomationMode,
    kind,
    engineActive: row.engineActive,
    legacySwitches,
    current,
    versions: versionRows.map((v) => ({
      id: v.id,
      version: v.version,
      createdAt: v.createdAt.toISOString(),
      createdBy: v.createdBy,
      note: v.note,
    })),
    source,
    baseFacts: BASE_FACTS,
    approvals,
    recentRuns,
  };
}
