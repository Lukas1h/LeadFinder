import { NextResponse } from "next/server";
import { sql } from "drizzle-orm";
import { db } from "@/db";
import { getChatContacts, requireLineChat } from "@/lib/lineChat";
import { recentThread } from "@/lib/lineChatThread";

/**
 * Texts to the automated lines from the line-chat friends (LINECHAT_CONTACTS)
 * or from another line, that arrived after `since` (ISO, by ingest time),
 * plus each such conversation's last 12 messages, oldest first, keyed
 * `${lineId}|${handle}`. Deliverability-check codes are left out. `now` is the
 * cursor for the next call.
 * GET /api/linechat/v1/inbox?since=2026-12-26T00:00:00Z
 */
export async function GET(req: Request) {
  const denied = requireLineChat(req);
  if (denied) return denied;

  const sinceRaw = new URL(req.url).searchParams.get("since");
  const since = sinceRaw && !Number.isNaN(Date.parse(sinceRaw)) ? new Date(sinceRaw) : new Date(Date.now() - 10 * 60_000);
  const now = new Date();

  const lines = await db.execute<{ id: string; label: string; phone: string }>(sql`
    select id, label, phone from imessage_lines where kind = 'imessage_bridge' order by label`);
  const handles = [...(await getChatContacts()), ...lines.rows.map((line) => line.phone)];
  const handleList = sql.join(handles.map((h) => sql`${h}`), sql`, `);

  const fresh = await db.execute<{ id: string; line_id: string; handle: string; body: string | null; sent_at: Date; created_at: Date }>(sql`
    select m.id, m.line_id, m.handle, m.body, m.sent_at, m.created_at from imessage_messages m
     where m.handle in (${handleList}) and m.direction = 'in'
       and m.created_at > ${since.toISOString()}::timestamptz and m.created_at <= ${now.toISOString()}::timestamptz
       and not exists (select 1 from deliverability_checks c
                        where c.to_line_id = m.line_id and m.body like '%' || c.token || '%')
     order by m.created_at limit 50`);

  const keys = [...new Set(fresh.rows.map((row) => `${row.line_id}|${row.handle}`))];
  const threads: Record<string, { direction: string; body: string | null; sentAt: string }[]> = {};
  for (const key of keys) {
    const [lineId, handle] = key.split("|");
    threads[key] = await recentThread(lineId, handle);
  }

  return NextResponse.json({
    now: now.toISOString(),
    lines: lines.rows.map((line) => ({ id: line.id, label: line.label, phone: line.phone })),
    messages: fresh.rows.map((row) => ({
      id: row.id,
      lineId: row.line_id,
      handle: row.handle,
      body: row.body,
      sentAt: new Date(row.sent_at).toISOString(),
      receivedAt: new Date(row.created_at).toISOString(),
    })),
    threads,
  });
}
