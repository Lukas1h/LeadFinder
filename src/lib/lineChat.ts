/**
 * Line chat (since 2026-12-16; reworked 2026-12-17). The warm-up contacts
 * (Lukas's 541 and two friends who agreed) text the automated lines and an
 * LLM answers in one casual, slightly sarcastic texting style
 * (bridge/linechat/, on imac-server). Lukas's 916 thread and the 541-733
 * friend's threads get tools (shell, web, read-only DB, send_text). The daemon
 * talks to the app only through /api/linechat/v1/*: `inbox` lists texts from
 * chat-enabled contacts to the lines, `send`/`send-text` queue answers —
 * both refuse any recipient who is not chat-enabled, and `send-text` refuses
 * agent numbers outright, so chat can never reach an agent.
 */
import { createHash, timingSafeEqual } from "node:crypto";
import { NextResponse } from "next/server";
import { eq, sql } from "drizzle-orm";
import { db } from "@/db";
import { agents, imessageLines, imessageOutbox, linechatContacts } from "@/db/schema";
import { LUKAS_PHONE_541 } from "@/lib/lukasPhones";

/** Who the lines may chat with: Lukas's 541 and the two warm-up friends. */
export const LINECHAT_CONTACTS: readonly string[] = [LUKAS_PHONE_541, "+15413750022", "+15417337873"];
/** Most texts one line may queue to one contact through `send` per rolling hour. */
export const LINECHAT_HOURLY_CAP = 250;

/**
 * Every phone chat mode is enabled for: the seeded defaults plus the runtime
 * `linechat_contacts` rows (people Lukas enabled from inside a conversation).
 * The table is the source of truth once seeded; the seeds stay as a safety net
 * so an empty/lost table can never lock Lukas himself out.
 */
export async function getChatContacts(): Promise<string[]> {
  const rows = await db.select({ phone: linechatContacts.phone }).from(linechatContacts);
  return [...new Set([...LINECHAT_CONTACTS, ...rows.map((r) => r.phone)])];
}

/** Enable chat mode for one E.164 number (idempotent). */
export async function enableChatContact(phone: string, label?: string | null): Promise<void> {
  await db
    .insert(linechatContacts)
    .values({ phone, label: label?.trim() ? label.trim().slice(0, 80) : null })
    .onConflictDoNothing();
}

/** Normalise a user-supplied number to E.164 (+1…), or null when unusable. */
export function normalizeChatPhone(value: unknown): string | null {
  const digits = String(value ?? "").replace(/\D/g, "");
  if (digits.length === 10) return `+1${digits}`;
  if (digits.length === 11 && digits.startsWith("1")) return `+${digits}`;
  return null;
}

export type ChatRecipientKind = "contact" | "agent" | "line" | "unknown";

/**
 * What a chat send to `to` (E.164) would hit: an enabled chat contact, a
 * real-estate agent in the database (never textable through chat), one of
 * the lines' own numbers, or somebody entirely new (needs chat mode enabled
 * first). Contacts win over agents (Lukas's own number has an agent row).
 */
export async function chatRecipientKind(to: string): Promise<ChatRecipientKind> {
  const contacts = await getChatContacts();
  if (contacts.includes(to)) return "contact";

  const digits10 = to.replace(/\D/g, "").slice(-10);
  const [agent] = await db
    .select({ id: agents.id })
    .from(agents)
    .where(sql`right(regexp_replace(coalesce(${agents.phone}, ''), '\\D', '', 'g'), 10) = ${digits10}`)
    .limit(1);
  if (agent) return "agent";

  const [line] = await db
    .select({ id: imessageLines.id })
    .from(imessageLines)
    .where(eq(imessageLines.phone, to))
    .limit(1);
  if (line) return "line";

  return "unknown";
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
 * /api/linechat/v1/send and /send-text. Throws LineChatSendError.
 */
export async function queueLineChatTexts(
  lineId: string,
  to: string,
  texts: string[],
  delaysMs?: number[]
): Promise<string[]> {
  const [line] = await db
    .select({ id: imessageLines.id })
    .from(imessageLines)
    .where(eq(imessageLines.id, lineId));
  if (!line) throw new LineChatSendError("unknown line", 404);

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
