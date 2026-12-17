import { NextResponse } from "next/server";
import { sql } from "drizzle-orm";
import { db } from "@/db";
import { LINECHAT_CONTACTS, LINECHAT_HOURLY_CAP, requireLineChat } from "@/lib/lineChat";

/**
 * Queue a line-chat answer: POST { lineId, to, texts: string[] (1–5), delaysMs?: number[] }.
 * `to` must be one of LINECHAT_CONTACTS (lib/lineChat.ts) — anything else is
 * refused, so this can never text an agent. Each text becomes one warm-up
 * outbox row, sent in order: text i waits delaysMs[i]
 * (0–20 s, default 0 for the first and 4 s after) via `send_after`.
 */
export async function POST(req: Request) {
  const denied = requireLineChat(req);
  if (denied) return denied;

  let body: { lineId?: unknown; to?: unknown; texts?: unknown; delaysMs?: unknown };
  try {
    body = await req.json();
  } catch {
    return NextResponse.json({ error: "invalid JSON" }, { status: 400 });
  }
  const lineId = typeof body.lineId === "string" ? body.lineId : "";
  const texts = Array.isArray(body.texts)
    ? body.texts.filter((t): t is string => typeof t === "string").map((t) => t.trim()).filter(Boolean)
    : [];
  const to = typeof body.to === "string" ? body.to.trim() : "";
  if (!LINECHAT_CONTACTS.includes(to)) return NextResponse.json({ error: "to must be a line-chat contact" }, { status: 403 });
  if (!/^[0-9a-f-]{36}$/i.test(lineId)) return NextResponse.json({ error: "lineId required" }, { status: 400 });
  if (texts.length < 1 || texts.length > 5) return NextResponse.json({ error: "texts: 1 to 5 strings" }, { status: 400 });
  if (texts.some((t) => t.length > 700)) return NextResponse.json({ error: "a text is over 700 characters" }, { status: 400 });
  const delays = texts.map((_, i) => {
    const raw = Array.isArray(body.delaysMs) ? Number(body.delaysMs[i]) : NaN;
    const fallback = i === 0 ? 0 : 4000;
    return Number.isFinite(raw) ? Math.min(20_000, Math.max(0, Math.round(raw))) : fallback;
  });

  const [line] = (await db.execute<{ id: string }>(sql`
    select id from imessage_lines where id = ${lineId}::uuid and kind = 'imessage_bridge'`)).rows;
  if (!line) return NextResponse.json({ error: "unknown line" }, { status: 404 });

  const [recent] = (await db.execute<{ n: number }>(sql`
    select count(*)::int as n from imessage_outbox
     where line_id = ${lineId}::uuid and kind = 'warmup' and recipient_phone = ${to}
       and created_at > now() - interval '1 hour' and send_after <= created_at + interval '2 minutes'`)).rows;
  if ((recent?.n ?? 0) + texts.length > LINECHAT_HOURLY_CAP) {
    return NextResponse.json({ error: `hourly cap of ${LINECHAT_HOURLY_CAP} texts reached` }, { status: 429 });
  }

  let at = Date.now();
  const ids: string[] = [];
  for (let i = 0; i < texts.length; i++) {
    at += delays[i];
    const [row] = (await db.execute<{ id: string }>(sql`
      insert into imessage_outbox (line_id, kind, recipient_phone, parts, status, send_after)
      values (${lineId}::uuid, 'warmup', ${to}, ${sql`array[${texts[i]}]::text[]`}, 'pending', ${new Date(at).toISOString()}::timestamptz)
      returning id`)).rows;
    ids.push(row.id);
  }
  return NextResponse.json({ ok: true, queued: ids });
}
