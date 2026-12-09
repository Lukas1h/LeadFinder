import { and, asc, desc, eq, inArray, isNull, lte } from "drizzle-orm";
import { db } from "@/db";
import {
  agents,
  imessageLines,
  imessageMessages,
  markets,
  messagePresets,
  messagePresetVariants,
  replyRules,
  replyRuns,
  type ReplyRule,
} from "@/db/schema";
import type { RenderedCandidate } from "@/lib/autoReply/types";

/**
 * Reads for the Auto replies page and the inbox approval card. Everything
 * here is SELECT-only; writes live in ./actions.ts and lib/autoReply/actions.ts.
 */

export interface AutoReplyMarket {
  key: string;
  label: string;
  mode: string;
}

export interface PresetOption {
  id: string;
  name: string;
  channel: "sms" | "email";
  variants: { id: string; label: string; market: string | null }[];
}

export interface LineOption {
  id: string;
  label: string;
  marketKey: string | null;
}

export interface RunRow {
  id: string;
  createdAt: Date;
  agentName: string | null;
  agentId: string | null;
  handle: string;
  lineId: string | null;
  marketKey: string | null;
  mode: string;
  status: string;
  intent: string | null;
  confidence: number | null;
  read: Record<string, unknown> | null;
  candidates: RenderedCandidate[];
  chosenIndex: number | null;
  aiReason: string | null;
  flagReason: string | null;
  scheduledFor: Date | null;
  exchange: { direction: "in" | "out"; body: string | null; sentAt: Date }[];
}

export async function getAutoReplyPageData() {
  const [marketRows, rules, presets, variants, lines] = await Promise.all([
    db
      .select({ key: markets.key, label: markets.label, mode: markets.autoReplyMode })
      .from(markets)
      .orderBy(asc(markets.sortOrder), asc(markets.label)),
    db.select().from(replyRules).orderBy(asc(replyRules.position), asc(replyRules.createdAt)),
    db
      .select({ id: messagePresets.id, name: messagePresets.name, channel: messagePresets.channel })
      .from(messagePresets)
      .where(isNull(messagePresets.archivedAt))
      .orderBy(asc(messagePresets.name)),
    db
      .select({
        id: messagePresetVariants.id,
        presetId: messagePresetVariants.presetId,
        label: messagePresetVariants.label,
        market: messagePresetVariants.market,
      })
      .from(messagePresetVariants)
      .where(isNull(messagePresetVariants.archivedAt))
      .orderBy(asc(messagePresetVariants.createdAt)),
    db
      .select({
        id: imessageLines.id,
        label: imessageLines.label,
        phone: imessageLines.phone,
        marketKey: imessageLines.marketKey,
      })
      .from(imessageLines)
      .orderBy(asc(imessageLines.phone)),
  ]);

  const presetOptions: PresetOption[] = presets.map((p) => ({
    id: p.id,
    name: p.name,
    channel: p.channel as "sms" | "email",
    variants: variants.filter((v) => v.presetId === p.id).map(({ id, label, market }) => ({ id, label, market })),
  }));

  const runs = await getRecentRuns(50);

  return {
    markets: marketRows satisfies AutoReplyMarket[],
    rules: rules satisfies ReplyRule[],
    presets: presetOptions,
    lines: lines.map((l) => ({ id: l.id, label: l.label || l.phone, marketKey: l.marketKey })) satisfies LineOption[],
    runs,
  };
}

const runColumns = {
  id: replyRuns.id,
  createdAt: replyRuns.createdAt,
  agentId: replyRuns.agentId,
  agentName: agents.name,
  handle: replyRuns.handle,
  lineId: replyRuns.lineId,
  marketKey: imessageLines.marketKey,
  mode: replyRuns.mode,
  status: replyRuns.status,
  read: replyRuns.read,
  candidates: replyRuns.candidates,
  chosenIndex: replyRuns.chosenIndex,
  aiReason: replyRuns.aiReason,
  flagReason: replyRuns.flagReason,
  scheduledFor: replyRuns.scheduledFor,
};

type RawRun = {
  id: string;
  createdAt: Date;
  agentId: string | null;
  agentName: string | null;
  handle: string;
  lineId: string | null;
  marketKey: string | null;
  mode: string;
  status: string;
  read: Record<string, unknown> | null;
  candidates: unknown[];
  chosenIndex: number | null;
  aiReason: string | null;
  flagReason: string | null;
  scheduledFor: Date | null;
};

function shape(r: RawRun, exchange: RunRow["exchange"]): RunRow {
  const read = r.read ?? null;
  return {
    ...r,
    candidates: (r.candidates ?? []) as RenderedCandidate[],
    intent: typeof read?.intent === "string" ? read.intent : null,
    confidence: typeof read?.confidence === "number" ? read.confidence : null,
    exchange,
  };
}

/** The messages a run read: the thread up to when it ran (last 20). */
async function exchangeFor(lineId: string | null, handle: string, upTo: Date): Promise<RunRow["exchange"]> {
  if (!lineId) return [];
  const rows = await db
    .select({ direction: imessageMessages.direction, body: imessageMessages.body, sentAt: imessageMessages.sentAt })
    .from(imessageMessages)
    .where(
      and(
        eq(imessageMessages.lineId, lineId),
        eq(imessageMessages.handle, handle),
        lte(imessageMessages.sentAt, upTo)
      )
    )
    .orderBy(desc(imessageMessages.sentAt))
    .limit(20);
  return rows.reverse().map((m) => ({ direction: m.direction === "out" ? "out" : "in", body: m.body, sentAt: m.sentAt }));
}

export async function getRecentRuns(limit: number): Promise<RunRow[]> {
  const rows = (await db
    .select(runColumns)
    .from(replyRuns)
    .leftJoin(agents, eq(agents.id, replyRuns.agentId))
    .leftJoin(imessageLines, eq(imessageLines.id, replyRuns.lineId))
    .orderBy(desc(replyRuns.createdAt))
    .limit(limit)) as RawRun[];
  if (rows.length === 0) return [];

  // One query for every run's thread, then sliced per run.
  const lineIds = [...new Set(rows.map((r) => r.lineId).filter((x): x is string => !!x))];
  const handles = [...new Set(rows.map((r) => r.handle))];
  const msgs = lineIds.length
    ? await db
        .select({
          lineId: imessageMessages.lineId,
          handle: imessageMessages.handle,
          direction: imessageMessages.direction,
          body: imessageMessages.body,
          sentAt: imessageMessages.sentAt,
        })
        .from(imessageMessages)
        .where(and(inArray(imessageMessages.lineId, lineIds), inArray(imessageMessages.handle, handles)))
        .orderBy(asc(imessageMessages.sentAt))
    : [];

  return rows.map((r) => {
    const thread = msgs
      .filter((m) => m.lineId === r.lineId && m.handle === r.handle && m.sentAt <= r.createdAt)
      .slice(-20)
      .map((m) => ({ direction: (m.direction === "out" ? "out" : "in") as "in" | "out", body: m.body, sentAt: m.sentAt }));
    return shape(r, thread);
  });
}

/**
 * The run the inbox should show for an open conversation: the newest run for
 * this line + handle when it's awaiting approval, scheduled (cancellable
 * until it sends), flagged, or shadow.
 */
export async function getInboxReplyRun(lineId: string, handle: string): Promise<RunRow | null> {
  const [r] = (await db
    .select(runColumns)
    .from(replyRuns)
    .leftJoin(agents, eq(agents.id, replyRuns.agentId))
    .leftJoin(imessageLines, eq(imessageLines.id, replyRuns.lineId))
    .where(and(eq(replyRuns.lineId, lineId), eq(replyRuns.handle, handle)))
    .orderBy(desc(replyRuns.createdAt))
    .limit(1)) as RawRun[];
  if (!r || !["awaiting_approval", "scheduled", "flagged", "shadow"].includes(r.status)) return null;
  return shape(r, await exchangeFor(r.lineId, r.handle, r.createdAt));
}
