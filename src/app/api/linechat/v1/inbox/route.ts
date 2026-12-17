import { NextResponse } from "next/server";
import { sql } from "drizzle-orm";
import { db } from "@/db";
import { LINECHAT_RECIPIENT, requireLineChat } from "@/lib/lineChat";

/**
 * Lukas's texts (from his 541) to the automated lines that arrived after
 * `since` (ISO, by ingest time), plus each such line's last 30 messages with
 * him, oldest first. `now` is the cursor for the next call.
 * GET /api/linechat/v1/inbox?since=2026-12-17T00:00:00Z
 */
export async function GET(req: Request) {
  const denied = requireLineChat(req);
  if (denied) return denied;

  const sinceRaw = new URL(req.url).searchParams.get("since");
  const since = sinceRaw && !Number.isNaN(Date.parse(sinceRaw)) ? new Date(sinceRaw) : new Date(Date.now() - 10 * 60_000);
  const now = new Date();

  const lines = await db.execute<{ id: string; label: string; phone: string; market_key: string | null }>(sql`
    select id, label, phone, market_key from imessage_lines where kind = 'imessage_bridge' order by label`);

  const fresh = await db.execute<{ id: string; line_id: string; body: string | null; sent_at: Date; created_at: Date }>(sql`
    select id, line_id, body, sent_at, created_at from imessage_messages
     where handle = ${LINECHAT_RECIPIENT} and direction = 'in'
       and created_at > ${since.toISOString()}::timestamptz and created_at <= ${now.toISOString()}::timestamptz
     order by created_at limit 50`);

  const lineIds = [...new Set(fresh.rows.map((row) => row.line_id))];
  const threads: Record<string, { direction: string; body: string | null; sentAt: string }[]> = {};
  for (const lineId of lineIds) {
    const rows = await db.execute<{ direction: string; body: string | null; sent_at: Date }>(sql`
      select direction, body, sent_at from imessage_messages
       where line_id = ${lineId}::uuid and handle = ${LINECHAT_RECIPIENT}
       order by sent_at desc limit 30`);
    threads[lineId] = rows.rows
      .reverse()
      .map((row) => ({ direction: row.direction, body: row.body, sentAt: new Date(row.sent_at).toISOString() }));
  }

  return NextResponse.json({
    now: now.toISOString(),
    lines: lines.rows.map((line) => ({ id: line.id, label: line.label, phone: line.phone, market: line.market_key })),
    messages: fresh.rows.map((row) => ({
      id: row.id,
      lineId: row.line_id,
      body: row.body,
      sentAt: new Date(row.sent_at).toISOString(),
      receivedAt: new Date(row.created_at).toISOString(),
    })),
    threads,
  });
}
