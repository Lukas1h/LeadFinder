import { NextResponse } from "next/server";
import { and, desc, eq, inArray, ne, sql } from "drizzle-orm";
import { db } from "@/db";
import { agents, imessageLines, imessageOutbox, markets, phoneHosts, phones } from "@/db/schema";
import type { PacingLine } from "@/lib/autoOutreach/pacing";
import { coldSendDue, effectiveCap, startOfLocalDay } from "@/lib/autoOutreach/pacing";
import { requireHubHost } from "@/lib/phoneHub/hubAuth";
import { loadLineStats, type LineStats } from "@/lib/phoneHub/lineStats";
import { listPendingThreadScreenshots } from "@/lib/threadScreenshot";
import { loadOutboxCounts } from "@/lib/serverStatus/data";

/**
 * A phone hub checking in (bridge/hub/ lib/leadfinder.mjs, every 60 s).
 *
 * Stores the whole report on the hub's row and copies the hardware fields the
 * hub knows onto the `phones` table — the hub is the only thing that sees a
 * phone on USB, so it is what fills in udid/model/ios_version. It never
 * creates a phone: a hub phone with no row is listed in the reply with a null
 * assignment, and Lukas adopts it on /server.
 *
 * The reply is what the hub's dashboard shows: each phone's line assignment,
 * and (when requested) the line's queues, today's sending state and the wall
 * dashboard's per-line stats (lib/phoneHub/lineStats.ts). It also carries any
 * pending thread-screenshot requests for the reported phones' lines
 * (lib/threadScreenshot.ts).
 */

const DAY_MS = 24 * 60 * 60 * 1000;
/** Newest pending/sending outbox rows in a queue report. */
const RECENT_ITEMS = 10;
/** First `queue_snapshot` entries in a queue report. */
const UPCOMING_ITEMS = 10;
/** Preview text in a queue item. */
const PREVIEW_CHARS = 140;

type JsonObject = Record<string, unknown>;

function asRecord(value: unknown): JsonObject | null {
  return value != null && typeof value === "object" && !Array.isArray(value) ? (value as JsonObject) : null;
}

function asString(value: unknown): string | null {
  return typeof value === "string" && value.length > 0 ? value : null;
}

/** A pending/sending text or a cold-queue lead, as bridge/hub/SPEC.md QueueItem. */
interface QueueItem {
  id: string;
  /** "manual" | "auto_cold" | "cold_queue" (bridge/hub/SPEC.md QueueItem). */
  kind: string;
  /** The agent's name when the row is linked to one. */
  name: string | null;
  to: string;
  preview: string;
  status: string;
  createdAt: string | null;
  /** The listing's city for a cold-queue lead (the wall dashboard shows it, not the address); null otherwise. */
  city: string | null;
}

interface QueueReport {
  pending: QueueItem[];
  upcoming: QueueItem[];
  sentToday: number;
  cap: number;
  nextSendAt: string | null;
  at: string;
}

/** The phones row plus its line, for the reply. */
interface PhoneRow {
  id: string;
  label: string;
  lineId: string | null;
}

/** A line as the hub sees it: the number and market behind the phone. */
interface HubLine {
  id: string;
  phone: string;
  marketKey: string | null;
  marketLabel: string | null;
  autoSend: boolean;
  pausedReason: string | null;
  timeZone: string;
  dailyCap: number;
  rampStartedAt: Date | null;
  sendDays: number[];
  sendStartMinute: number;
  sendEndMinute: number;
  breakStartMinute: number | null;
  breakEndMinute: number | null;
  minGapSeconds: number;
  maxGapSeconds: number;
  nextSendAt: Date | null;
}

/**
 * The `phones` row behind a hub phone: same id, or else the same udid. A phone
 * adopted on /server gets a random id while the hub config names it (e.g.
 * "iphone-6s-plus"), so the udid is what ties the two together.
 */
async function rowIdFor(hubId: string, udid: string | null): Promise<string | null> {
  const [byId] = await db.select({ id: phones.id }).from(phones).where(eq(phones.id, hubId));
  if (byId) return byId.id;
  if (!udid) return null;
  const [byUdid] = await db.select({ id: phones.id }).from(phones).where(eq(phones.udid, udid));
  return byUdid?.id ?? null;
}

/** Copy what the hub saw on USB onto its `phones` row, never creating one. */
async function syncHardware(id: string, reported: JsonObject, hostId: string, now: Date): Promise<void> {

  const usb = asRecord(reported.usb);
  const udid = asString(reported.udid);
  const btAddress = asString(reported.btAddress);
  // Only set what the hub actually reported: an unplugged phone's usb block is
  // { connected: false } and must not wipe the model it was last seen with.
  const model = asString(usb?.productType);
  const iosVersion = asString(usb?.iosVersion);

  // udid is unique: a different phone already carrying it wins (a stale hub
  // config shouldn't steal a phone's identity).
  let nextUdid = udid;
  if (udid) {
    const [taken] = await db
      .select({ id: phones.id })
      .from(phones)
      .where(and(eq(phones.udid, udid), ne(phones.id, id)));
    if (taken) nextUdid = null;
  }

  await db
    .update(phones)
    .set({
      ...(nextUdid ? { udid: nextUdid } : {}),
      ...(model ? { model } : {}),
      ...(iosVersion ? { iosVersion } : {}),
      ...(btAddress ? { btAddress } : {}),
      hostId,
      updatedAt: now,
    })
    .where(eq(phones.id, id));
}

/** The line's pending/sending texts, newest first. */
async function pendingItems(lineId: string): Promise<QueueItem[]> {
  const rows = await db
    .select({
      id: imessageOutbox.id,
      kind: imessageOutbox.kind,
      name: agents.name,
      to: imessageOutbox.recipientPhone,
      parts: imessageOutbox.parts,
      status: imessageOutbox.status,
      createdAt: imessageOutbox.createdAt,
    })
    .from(imessageOutbox)
    .leftJoin(agents, eq(agents.id, imessageOutbox.agentId))
    .where(and(eq(imessageOutbox.lineId, lineId), inArray(imessageOutbox.status, ["pending", "sending"])))
    .orderBy(desc(imessageOutbox.createdAt))
    .limit(RECENT_ITEMS);

  return rows.map((row) => {
    const first = Array.isArray(row.parts) && typeof row.parts[0] === "string" ? row.parts[0] : "";
    return {
      id: row.id,
      kind: row.kind,
      name: row.name ?? null,
      to: row.to,
      preview: first.slice(0, PREVIEW_CHARS),
      status: row.status,
      createdAt: row.createdAt.toISOString(),
      city: null,
    };
  });
}

/** One saved cold-queue entry (lib/autoOutreach/pick.ts ColdQueueEntry), as the hub shows it. */
function coldQueueItem(value: unknown): QueueItem | null {
  const entry = asRecord(value);
  const id = asString(entry?.agentId);
  const to = asString(entry?.phone);
  if (!entry || !id || !to) return null;

  const place = [asString(entry.address), asString(entry.city)].filter((part): part is string => part != null).join(", ");
  const price = typeof entry.price === "number" && Number.isFinite(entry.price) ? entry.price : null;
  const preview = [asString(entry.badge), place, price != null ? `$${price.toLocaleString("en-US")}` : null]
    .filter((part): part is string => part != null && part !== "")
    .join(" · ");

  return {
    id,
    kind: "cold_queue",
    name: asString(entry.agentName),
    to,
    preview: preview.slice(0, PREVIEW_CHARS),
    status: "queued",
    createdAt: null,
    city: asString(entry.city),
  };
}

/**
 * The first few `queue_snapshot` entries, sliced in SQL. The snapshot is
 * megabytes (it holds the market's whole board), and Neon transfer is metered,
 * so `jsonb_array_elements … WITH ORDINALITY` plus `ord <= 10` reads only the
 * head — never the whole column.
 */
async function upcomingItems(lineId: string): Promise<QueueItem[]> {
  const result = await db.execute<{ entry: unknown }>(sql`
    select e.value as entry
      from ${imessageLines} l
      cross join lateral jsonb_array_elements(coalesce(l.queue_snapshot, '[]'::jsonb)) with ordinality as e(value, ord)
     where l.id = ${lineId}::uuid and e.ord <= ${UPCOMING_ITEMS}
     order by e.ord`);

  return result.rows
    .map((row) => coldQueueItem(row.entry))
    .filter((item): item is QueueItem => item !== null);
}

/**
 * A phone's line queue plus today's sending state, and the line's stats for
 * the wall dashboard. The counts/cap are the same helpers /server uses
 * (lib/serverStatus/data.ts), so the hub dashboard and the Server page can't
 * disagree about what "sent today" means; they're read once for both.
 */
async function queueAndStatsFor(
  phoneId: string,
  line: PacingLine & { id: string; autoSend: boolean; pausedReason: string | null },
  now: Date,
  withStats: boolean
): Promise<{ queue: QueueReport; stats: LineStats | null }> {
  const sevenDaysAgo = new Date(now.getTime() - 7 * DAY_MS);
  const todayStart = startOfLocalDay(now, line.timeZone);
  const cap = effectiveCap(line, now);
  const [pending, upcoming, counts] = await Promise.all([
    pendingItems(line.id),
    upcomingItems(line.id),
    loadOutboxCounts(line.id, todayStart, sevenDaysAgo),
  ]);
  const stats = !withStats ? null : await loadLineStats(
    {
      lineId: line.id,
      phoneId,
      autoSend: line.autoSend,
      pausedReason: line.pausedReason,
      todayStart,
      sentToday: counts.sentToday,
      sent7d: counts.sent7d,
      failed7d: counts.failed7d,
      cap,
      due: coldSendDue(line, counts.sentToday, now, line.id),
    },
    now
  );
  return {
    queue: {
      pending,
      upcoming,
      sentToday: counts.sentToday,
      cap,
      nextSendAt: line.nextSendAt ? line.nextSendAt.toISOString() : null,
      at: now.toISOString(),
    },
    stats,
  };
}

export async function POST(req: Request) {
  const auth = await requireHubHost(req);
  if (auth instanceof Response) return auth;
  const host = auth;

  const report = asRecord(await req.json().catch(() => null));
  if (!report) return NextResponse.json({ error: "body must be a JSON object" }, { status: 400 });
  if (!Array.isArray(report.phones)) {
    return NextResponse.json({ error: "phones must be an array" }, { status: 400 });
  }

  const now = new Date();
  await db
    .update(phoneHosts)
    .set({ lastSeenAt: now, lastReport: report })
    .where(eq(phoneHosts.id, host.id));

  // Every phone the hub reported, in its order, ignoring items without an id.
  // `rowId` is the matching `phones` row (by id, else udid); replies keep the hub's id.
  const reported: { id: string; rowId: string | null; label: string | null }[] = [];
  for (const item of report.phones) {
    const phone = asRecord(item);
    const id = asString(phone?.id);
    if (!phone || !id) continue;
    const rowId = await rowIdFor(id, asString(phone.udid));
    reported.push({ id, rowId, label: asString(phone.label) });
    if (rowId) await syncHardware(rowId, phone, host.id, now);
  }

  const ids = [...new Set(reported.map((phone) => phone.rowId).filter((id): id is string => id != null))];
  const rows: PhoneRow[] =
    ids.length === 0
      ? []
      : await db
          .select({ id: phones.id, label: phones.label, lineId: phones.lineId })
          .from(phones)
          .where(inArray(phones.id, ids));

  const lineIds = [...new Set(rows.map((row) => row.lineId).filter((id): id is string => id != null))];
  const lineRows: HubLine[] =
    lineIds.length === 0
      ? []
      : await db
          .select({
            id: imessageLines.id,
            phone: imessageLines.phone,
            marketKey: imessageLines.marketKey,
            marketLabel: markets.label,
            autoSend: imessageLines.autoSend,
            pausedReason: imessageLines.pausedReason,
            timeZone: imessageLines.timeZone,
            dailyCap: imessageLines.dailyCap,
            rampStartedAt: imessageLines.rampStartedAt,
            sendDays: imessageLines.sendDays,
            sendStartMinute: imessageLines.sendStartMinute,
            sendEndMinute: imessageLines.sendEndMinute,
            breakStartMinute: imessageLines.breakStartMinute,
            breakEndMinute: imessageLines.breakEndMinute,
            minGapSeconds: imessageLines.minGapSeconds,
            maxGapSeconds: imessageLines.maxGapSeconds,
            nextSendAt: imessageLines.nextSendAt,
          })
          .from(imessageLines)
          .leftJoin(markets, eq(markets.key, imessageLines.marketKey))
          .where(inArray(imessageLines.id, lineIds));

  const rowById = new Map(rows.map((row) => [row.id, row]));
  const lineById = new Map(lineRows.map((line) => [line.id, line]));

  const wantQueues = report.wantQueues === true;
  // The hub asks for stats at most every 5 min (bridge/hub/lib/leadfinder.mjs
  // STATS_INTERVAL_MS); queues stay every 60 s.
  const wantStats = wantQueues && report.wantStats === true;
  const queues: Record<string, QueueReport> = {};
  const stats: Record<string, LineStats> = {};

  const phonesReply = [];
  for (const phone of reported) {
    const row = phone.rowId ? rowById.get(phone.rowId) : undefined;
    const line = row?.lineId ? lineById.get(row.lineId) ?? null : null;
    phonesReply.push({
      id: phone.id,
      // A label from LeadFinder (the phone row) overrides the hub's config label.
      label: row?.label ?? phone.label ?? phone.id,
      assignment: line
        ? {
            lineId: line.id,
            linePhone: line.phone,
            marketKey: line.marketKey,
            marketLabel: line.marketLabel,
            autoSend: line.autoSend,
            pausedReason: line.pausedReason,
          }
        : null,
    });

    if (wantQueues && line) {
      const result = await queueAndStatsFor(phone.rowId ?? phone.id, line, now, wantStats);
      queues[phone.id] = result.queue;
      if (result.stats) stats[phone.id] = result.stats;
    }
  }

  // Pending thread-screenshot requests for this hub's reported phones' lines
  // (lib/threadScreenshot.ts): the hub captures each on the named phone and
  // posts the PNG to /api/hub/v1/screenshot-result.
  // Keyed to the hub's phone id: that is the phone the hub captures on.
  const hubIdByRowId = new Map(reported.filter((p) => p.rowId).map((p) => [p.rowId as string, p.id]));
  const phoneIdByLineId = new Map(
    rows.filter((row) => row.lineId).map((row) => [row.lineId as string, hubIdByRowId.get(row.id) ?? row.id])
  );
  const pendingScreenshots = await listPendingThreadScreenshots(lineIds);
  const screenshots = pendingScreenshots
    .filter((item) => phoneIdByLineId.has(item.lineId))
    .map((item) => ({ ...item, phoneId: phoneIdByLineId.get(item.lineId) as string }));

  return NextResponse.json({
    ok: true,
    phones: phonesReply,
    screenshots,
    ...(wantQueues ? { queues } : {}),
    ...(wantStats ? { stats } : {}),
  });
}
