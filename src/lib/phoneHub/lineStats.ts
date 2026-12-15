import { sql } from "drizzle-orm";
import { db } from "@/db";
import type { ColdDueReason } from "@/lib/autoOutreach/pacing";
import { REPLY_SETTLE_HOURS } from "@/lib/marketPerformance";

/**
 * Per-line numbers for the phone hub's wall dashboard (bridge/hub/web/),
 * returned by /api/hub/v1/report next to `queues`, only while the dashboard is
 * being watched (`wantQueues`). That is every 60 s around the clock now that
 * the hub's iMac is an always-on display, so every query here is a small
 * aggregate or a capped list of short columns: no jsonb blobs (the line's
 * `last_seen_info` is read path-by-path, `queue_snapshot` not at all), bodies
 * and details are cut in SQL.
 *
 * Names are first name + last initial only — it hangs on an office wall.
 * Shape documented in bridge/hub/SPEC.md (`LineStats`).
 */

const DAY_MS = 24 * 60 * 60 * 1000;
/** Newest replies shown (one per person). */
const RECENT_REPLIES = 5;
/** Reply preview length on the board. */
const PREVIEW_CHARS = 60;
/** Newest warn/error bridge events shown. */
const RECENT_ERRORS = 5;
const DETAIL_CHARS = 140;

export interface LineReplyRate {
  /** Cold texts sent in the window and at least REPLY_SETTLE_HOURS old. */
  texts: number;
  /** Of those, how many got an inbound text back on this line. */
  replied: number;
  /** replied / texts, 0…1; null with no texts. */
  rate: number | null;
}

export interface LineReply {
  /** "Jane D." — null when the number isn't linked to an agent. */
  who: string | null;
  preview: string;
  at: string;
  /** lib/replyIntent.ts: email | yes | decline | complex; null = not read yet. */
  intent: string | null;
}

export interface LineEvent {
  at: string;
  kind: string;
  severity: string;
  title: string;
  detail: string | null;
}

export interface LineStats {
  at: string;
  sentToday: number;
  cap: number;
  sent7d: number;
  failed7d: number;
  /** Distinct people who texted the line since local midnight / in 7 days. */
  repliesToday: number;
  replies7d: number;
  replyRate7d: LineReplyRate;
  replyRate30d: LineReplyRate;
  /** Latest inbound text per person, newest first (30 days). */
  recentReplies: LineReply[];
  /** Bookings created after their agent got a cold text from this line. */
  booked7d: number;
  booked30d: number;
  bookedTotal: number;
  /**
   * lib/autoOutreach/pacing.ts coldSendDue(): why the next cold text is or
   * isn't going out now, and when it next may (window opening, cap reset,
   * break end, gap).
   */
  due: { reason: ColdDueReason; nextAt: string | null };
  status: {
    autoSend: boolean;
    pausedReason: string | null;
    /** The line's map-bridge heartbeat. */
    lastSeenAt: string | null;
    bluetoothConnected: boolean | null;
    connectedSince: string | null;
    disconnects24h: number | null;
  };
  /** warn/error bridge_events for the line or phone in the last 24 h, newest first. */
  errors: LineEvent[];
  /** Outbox rows that failed since local midnight, and the newest one's error. */
  failedToday: number;
  lastFailure: { at: string; error: string | null } | null;
}

export interface LineStatsInput {
  lineId: string;
  phoneId: string;
  autoSend: boolean;
  pausedReason: string | null;
  todayStart: Date;
  sentToday: number;
  sent7d: number;
  failed7d: number;
  cap: number;
  due: { reason: ColdDueReason; nextAt: Date | null };
}

function iso(value: unknown): string | null {
  if (value == null) return null;
  const date = value instanceof Date ? value : new Date(String(value));
  return Number.isFinite(date.getTime()) ? date.toISOString() : null;
}

function num(value: unknown): number {
  const n = Number(value);
  return Number.isFinite(n) ? n : 0;
}

function rate(texts: unknown, replied: unknown): LineReplyRate {
  const t = num(texts);
  const r = num(replied);
  return { texts: t, replied: r, rate: t > 0 ? r / t : null };
}

/** "Jane Marie Doe" → "Jane D."; "jane" → "Jane"; null → null. */
export function shortName(full: string | null | undefined): string | null {
  const words = String(full ?? "")
    .replace(/\(.*?\)/g, " ")
    .split(/\s+/)
    .map((word) => word.replace(/[^\p{L}'’-]/gu, ""))
    .filter(Boolean);
  if (words.length === 0) return null;
  const cap = (word: string) => word.charAt(0).toUpperCase() + word.slice(1);
  const first = cap(words[0]);
  if (words.length === 1) return first;
  const last = words[words.length - 1];
  return `${first} ${last.charAt(0).toUpperCase()}.`;
}

function preview(body: unknown, hasAttachments: unknown): string {
  const text = typeof body === "string" ? body.replace(/\s+/g, " ").trim() : "";
  if (!text) return hasAttachments ? "[attachment]" : "";
  return text.length > PREVIEW_CHARS ? `${text.slice(0, PREVIEW_CHARS - 1)}…` : text;
}

export async function loadLineStats(input: LineStatsInput, now: Date): Promise<LineStats> {
  const { lineId, phoneId } = input;
  const todayStart = input.todayStart.toISOString();
  const since7 = new Date(now.getTime() - 7 * DAY_MS).toISOString();
  const since30 = new Date(now.getTime() - 30 * DAY_MS).toISOString();
  const since24h = new Date(now.getTime() - DAY_MS).toISOString();
  const settled = new Date(now.getTime() - REPLY_SETTLE_HOURS * 60 * 60 * 1000).toISOString();

  const [replyCounts, rates, recent, booked, line, events, failures] = await Promise.all([
    db.execute<{ today: number; week: number }>(sql`
      select count(distinct handle) filter (where sent_at >= ${todayStart}::timestamptz)::int as today,
             count(distinct handle)::int as week
        from imessage_messages
       where line_id = ${lineId}::uuid and direction = 'in' and sent_at >= ${since7}::timestamptz`),

    // Cold texts answered: an inbound text from the same number (or agent) on
    // this line after the cold text. Texts under REPLY_SETTLE_HOURS old are left
    // out, like lib/marketPerformance.ts, so a busy sending morning doesn't
    // drag the rate down before anyone had a chance to answer.
    db.execute<{ texts7: number; replied7: number; texts30: number; replied30: number }>(sql`
      select count(*) filter (where c.sent_at >= ${since7}::timestamptz)::int as texts7,
             count(*) filter (where c.sent_at >= ${since7}::timestamptz and c.replied)::int as replied7,
             count(*)::int as texts30,
             count(*) filter (where c.replied)::int as replied30
        from (
          select o.sent_at,
                 exists (
                   select 1 from imessage_messages m
                    where m.line_id = o.line_id and m.direction = 'in' and m.sent_at >= o.sent_at
                      and (m.handle = o.recipient_phone or (o.agent_id is not null and m.agent_id = o.agent_id))
                 ) as replied
            from imessage_outbox o
           where o.line_id = ${lineId}::uuid and o.kind = 'auto_cold' and o.status = 'sent'
             and o.sent_at >= ${since30}::timestamptz and o.sent_at <= ${settled}::timestamptz
        ) c`),

    db.execute<{ sent_at: string; body: string | null; intent: string | null; has_attachments: boolean; name: string | null }>(sql`
      select r.sent_at, r.body, r.intent, r.has_attachments, coalesce(a.name, ap.name) as name
        from (
          select distinct on (m.handle) m.handle, m.agent_id, m.sent_at, left(m.body, 120) as body,
                 m.intent, m.has_attachments
            from imessage_messages m
           where m.line_id = ${lineId}::uuid and m.direction = 'in' and m.sent_at >= ${since30}::timestamptz
           order by m.handle, m.sent_at desc
        ) r
        left join agents a on a.id = r.agent_id
        -- Not every inbound row is linked to its agent; the number usually is.
        left join agents ap on r.agent_id is null and ap.phone = r.handle
       order by r.sent_at desc
       limit ${RECENT_REPLIES}`),

    db.execute<{ week: number; month: number; total: number }>(sql`
      select count(*) filter (where b.created_at >= ${since7}::timestamptz)::int as week,
             count(*) filter (where b.created_at >= ${since30}::timestamptz)::int as month,
             count(*)::int as total
        from bookings b
       where b.contact_agent_id is not null
         and exists (
           select 1 from imessage_outbox o
            where o.line_id = ${lineId}::uuid and o.kind = 'auto_cold' and o.status = 'sent'
              and o.agent_id = b.contact_agent_id and o.sent_at <= b.created_at
         )`),

    // Only the few heartbeat fields needed, not the whole last_seen_info blob.
    db.execute<{
      last_seen_at: string | null;
      bt_connected: boolean | null;
      phone_connected: boolean | null;
      connected_since: string | null;
      disconnects24h: number | null;
    }>(sql`
      select last_seen_at,
             case when jsonb_typeof(last_seen_info #> '{bluetooth,connected}') = 'boolean'
                  then (last_seen_info #>> '{bluetooth,connected}')::boolean end as bt_connected,
             case when jsonb_typeof(last_seen_info -> 'phoneConnected') = 'boolean'
                  then (last_seen_info ->> 'phoneConnected')::boolean end as phone_connected,
             case when jsonb_typeof(last_seen_info #> '{bluetooth,connectedSince}') = 'string'
                  then last_seen_info #>> '{bluetooth,connectedSince}' end as connected_since,
             case when jsonb_typeof(last_seen_info #> '{bluetooth,disconnects24h}') = 'number'
                  then round((last_seen_info #>> '{bluetooth,disconnects24h}')::numeric)::int end as disconnects24h
        from imessage_lines
       where id = ${lineId}::uuid`),

    db.execute<{ at: string; kind: string; severity: string; title: string; detail: string | null }>(sql`
      select at, kind, severity, left(title, 120) as title, left(detail, ${DETAIL_CHARS}) as detail
        from bridge_events
       where (line_id = ${lineId}::uuid or phone_id = ${phoneId})
         and severity in ('warn', 'error') and at >= ${since24h}::timestamptz
       order by at desc
       limit ${RECENT_ERRORS}`),

    db.execute<{ failed: number; last_at: string | null; last_error: string | null }>(sql`
      select count(*)::int as failed,
             max(created_at) as last_at,
             (array_agg(left(error, 160) order by created_at desc))[1] as last_error
        from imessage_outbox
       where line_id = ${lineId}::uuid and status = 'failed' and created_at >= ${todayStart}::timestamptz`),
  ]);

  const rc = replyCounts.rows[0];
  const rr = rates.rows[0];
  const bk = booked.rows[0];
  const ln = line.rows[0];
  const fl = failures.rows[0];

  return {
    at: now.toISOString(),
    sentToday: input.sentToday,
    cap: input.cap,
    sent7d: input.sent7d,
    failed7d: input.failed7d,
    repliesToday: num(rc?.today),
    replies7d: num(rc?.week),
    replyRate7d: rate(rr?.texts7, rr?.replied7),
    replyRate30d: rate(rr?.texts30, rr?.replied30),
    recentReplies: recent.rows.map((row) => ({
      who: shortName(row.name),
      preview: preview(row.body, row.has_attachments),
      at: iso(row.sent_at) ?? now.toISOString(),
      intent: row.intent ?? null,
    })),
    booked7d: num(bk?.week),
    booked30d: num(bk?.month),
    bookedTotal: num(bk?.total),
    due: { reason: input.due.reason, nextAt: input.due.nextAt ? input.due.nextAt.toISOString() : null },
    status: {
      autoSend: input.autoSend,
      pausedReason: input.pausedReason,
      lastSeenAt: iso(ln?.last_seen_at),
      bluetoothConnected: ln?.bt_connected ?? ln?.phone_connected ?? null,
      connectedSince: iso(ln?.connected_since),
      disconnects24h: ln?.disconnects24h ?? null,
    },
    errors: events.rows.map((row) => ({
      at: iso(row.at) ?? now.toISOString(),
      kind: row.kind,
      severity: row.severity,
      title: row.title,
      detail: row.detail ?? null,
    })),
    failedToday: num(fl?.failed),
    lastFailure: num(fl?.failed) > 0 ? { at: iso(fl?.last_at) ?? now.toISOString(), error: fl?.last_error ?? null } : null,
  };
}
