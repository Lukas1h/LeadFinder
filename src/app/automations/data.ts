import { and, asc, desc, eq, gte, inArray, sql } from "drizzle-orm";
import { db } from "@/db";
import {
  agents,
  automationRuns,
  automations,
  automationVersions,
  imessageLines,
  type AutomationMode,
  type AutomationRunStatus,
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

export interface AutomationListItem {
  key: string;
  name: string;
  description: string | null;
  mode: AutomationMode;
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
  status: AutomationRunStatus;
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
    status: r.status as AutomationRunStatus,
    cursor: r.cursor,
    label: r.contextLabel ?? "",
    scheduledFor: iso(r.scheduledFor),
    createdAt: r.createdAt.toISOString(),
    finishedAt: iso(r.finishedAt),
    reason: r.reason,
    parts,
    feed,
    trace,
    // Same format as lib/autoReply/dispatch.ts inboxUrl().
    inboxHref: r.lineId
      ? `/inbox?line=${encodeURIComponent(r.lineId)}&h=${encodeURIComponent(r.handle)}`
      : null,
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
      version: automationVersions.version,
      source: sql<string | null>`${automationVersions.spec}->'trigger'->>'source'`,
    })
    .from(automations)
    .leftJoin(automationVersions, eq(automationVersions.id, automations.currentVersionId))
    .orderBy(asc(automations.createdAt), asc(automations.key));

  const ids = rows.map((r) => r.id);
  const [counts, approvals] = await Promise.all([
    loadCounts(ids),
    queryRuns({ status: "awaiting_approval" }, "asc"),
  ]);

  const items: AutomationListItem[] = rows.map((r) => ({
    key: r.key,
    name: r.name,
    description: r.description,
    mode: r.mode as AutomationMode,
    source: r.source,
    version: r.version ?? null,
    counts: counts.get(r.id) ?? emptyCounts(),
  }));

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
      currentVersionId: automations.currentVersionId,
    })
    .from(automations)
    .where(eq(automations.key, key))
    .limit(1);
  if (!row) return null;

  const [versionRows, currentRows, approvals, recentRuns] = await Promise.all([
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
    queryRuns({ automationId: row.id }, "desc", 100),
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
