/**
 * Line chat v2 (since 2026-12-26; replaces the 2026-12-16/17 personas). The
 * lines text four friends (Lukas's 541, (541) 375-0022, (541) 733-7873 and
 * (541) 900-2699) and each other so
 * the numbers look like ordinary people. The daemon (bridge/linechat/, on
 * imac-server) does the talking — one generic guy's name per line, only that
 * thread's last 12 texts plus its recent opener context, no tools — and reaches the app only
 * through /api/linechat/v1/*: `inbox`, `thread`, `send` (refuses anyone who
 * is not a friend or one of the lines) and `flag` (a line paused for a friend
 * who stopped replying to that line → a bridge event in the activity feed
 * naming the line and friend). Chat can never reach an agent.
 */
import { createHash, timingSafeEqual } from "node:crypto";
import { NextResponse } from "next/server";
import { eq, sql } from "drizzle-orm";
import { db } from "@/db";
import { imessageLines, imessageOutbox } from "@/db/schema";
import { LUKAS_PHONE_541 } from "@/lib/lukasPhones";

/** The friends the lines chat with (Lukas, 2026-12-26: only these; +15417337873 and +15419002699 added 2026-12-27). */
export const LINECHAT_CONTACTS: readonly string[] = [
  LUKAS_PHONE_541,
  "+15413750022",
  "+15417337873",
  "+15419002699",
];
/** Most texts one line may queue to one number through `send` per rolling hour. */
export const LINECHAT_HOURLY_CAP = 60;

/** The friends' numbers. */
export async function getChatContacts(): Promise<string[]> {
  return [...LINECHAT_CONTACTS];
}

/** The bridge lines' own numbers (they chat with each other too). */
export async function getLinePhones(): Promise<string[]> {
  const rows = await db
    .select({ phone: imessageLines.phone })
    .from(imessageLines)
    .where(eq(imessageLines.kind, "imessage_bridge"));
  return rows.map((row) => row.phone);
}

/** An error carrying the HTTP status the send routes should answer with. */
export class LineChatSendError extends Error {
  status: number;
  constructor(message: string, status: number) {
    super(message);
    this.status = status;
  }
}

/**
 * Queue line-chat texts (one warmup outbox row per text, due after the given
 * per-text delays) with the hourly per-contact cap enforced. Shared by
 * /api/linechat/v1/send. Throws LineChatSendError.
 */
export async function queueLineChatTexts(
  lineId: string,
  to: string,
  texts: string[],
  delaysMs?: number[]
): Promise<string[]> {
  const [line] = await db
    .select({ id: imessageLines.id, phone: imessageLines.phone })
    .from(imessageLines)
    .where(eq(imessageLines.id, lineId));
  if (!line) throw new LineChatSendError("unknown line", 404);
  if (line.phone === to) throw new LineChatSendError("a line can't text itself", 400);

  const [recent] = (
    await db.execute<{ n: number }>(sql`
      select count(*)::int as n from imessage_outbox
       where line_id = ${lineId}::uuid and kind = 'warmup' and recipient_phone = ${to}
         and created_at > now() - interval '1 hour' and send_after <= created_at + interval '2 minutes'`)
  ).rows;
  if ((recent?.n ?? 0) + texts.length > LINECHAT_HOURLY_CAP) {
    throw new LineChatSendError(`hourly cap of ${LINECHAT_HOURLY_CAP} texts reached`, 429);
  }

  const ids: string[] = [];
  let at = Date.now();
  for (let i = 0; i < texts.length; i++) {
    const raw = delaysMs ? Number(delaysMs[i]) : NaN;
    const delay = Number.isFinite(raw) ? Math.min(20_000, Math.max(0, Math.round(raw))) : i === 0 ? 0 : 4000;
    at += delay;
    const [row] = await db
      .insert(imessageOutbox)
      .values({
        lineId,
        kind: "warmup",
        recipientPhone: to,
        parts: [texts[i]],
        status: "pending",
        sendAfter: new Date(at),
      })
      .returning({ id: imessageOutbox.id });
    ids.push(row.id);
  }
  return ids;
}

/** Bearer token whose sha256 hex equals env LINECHAT_TOKEN_HASH, else a 401 response. */
export function requireLineChat(req: Request): Response | null {
  const expected = process.env.LINECHAT_TOKEN_HASH ?? "";
  const header = req.headers.get("authorization") ?? "";
  const token = header.startsWith("Bearer ") ? header.slice(7).trim() : "";
  if (!expected || token.length < 32) return NextResponse.json({ error: "unauthorized" }, { status: 401 });
  const got = Buffer.from(createHash("sha256").update(token).digest("hex"));
  const want = Buffer.from(expected);
  if (got.length !== want.length || !timingSafeEqual(got, want)) {
    return NextResponse.json({ error: "unauthorized" }, { status: 401 });
  }
  return null;
}
