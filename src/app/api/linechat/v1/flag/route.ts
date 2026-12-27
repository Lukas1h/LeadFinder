import { NextResponse } from "next/server";
import { eq } from "drizzle-orm";
import { db } from "@/db";
import { imessageLines } from "@/db/schema";
import { recordBridgeEvents } from "@/lib/bridgeEvents";
import { getChatContacts, requireLineChat } from "@/lib/lineChat";
import { LUKAS_PHONE_541 } from "@/lib/lukasPhones";

function fmt(phone: string): string {
  const d = phone.replace(/\D/g, "").slice(-10);
  return d.length === 10 ? `(${d.slice(0, 3)}) ${d.slice(3, 6)}-${d.slice(6)}` : phone;
}

/**
 * A line-chat friend stopped replying to one line: the daemon sent that
 * friend 2 texts from this line with no reply to that line, so only this line
 * stops texting them first until they reply to it, and Lukas checks on it.
 * One `linechat_quiet` bridge event per (friend, line) pause (dedupe by the
 * line and the friend's last inbound time to that line), shown in the activity
 * feed with the line and friend named.
 * POST { handle, lineId?, sentSinceReply?, lastInboundAt? }
 */
export async function POST(req: Request) {
  const denied = requireLineChat(req);
  if (denied) return denied;
  let body: { handle?: unknown; lineId?: unknown; sentSinceReply?: unknown; lastInboundAt?: unknown };
  try {
    body = await req.json();
  } catch {
    return NextResponse.json({ error: "invalid JSON" }, { status: 400 });
  }
  const handle = typeof body.handle === "string" ? body.handle.trim() : "";
  if (!(await getChatContacts()).includes(handle)) {
    return NextResponse.json({ error: "handle must be a line-chat friend" }, { status: 403 });
  }
  const lineId = typeof body.lineId === "string" && /^[0-9a-f-]{36}$/i.test(body.lineId) ? body.lineId : null;
  const lastInboundAt =
    typeof body.lastInboundAt === "string" && !Number.isNaN(Date.parse(body.lastInboundAt)) ? body.lastInboundAt : null;
  const sent = Number.isFinite(Number(body.sentSinceReply)) ? Number(body.sentSinceReply) : 2;
  const who = handle === LUKAS_PHONE_541 ? "Your 541" : fmt(handle);
  const [line] = lineId
    ? await db
        .select({ label: imessageLines.label, phone: imessageLines.phone })
        .from(imessageLines)
        .where(eq(imessageLines.id, lineId))
    : [];
  const lineName = line
    ? line.label?.trim() ||
      (() => {
        const area = line.phone.replace(/^\+1/, "").slice(0, 3);
        return area ? `${area} line` : "Line";
      })()
    : null;
  const lineRef = lineName ? `the ${lineName}` : "a line";
  const since = lastInboundAt
    ? ` since ${new Date(lastInboundAt).toLocaleString("en-US", { timeZone: "America/Los_Angeles", month: "short", day: "numeric", hour: "numeric", minute: "2-digit" })}`
    : "";

  await recordBridgeEvents([
    {
      kind: "linechat_quiet",
      severity: "warn",
      at: new Date(),
      lineId,
      title: `${who} isn't replying to ${lineRef}`,
      detail: `${sent} texts from ${lineRef} without a reply${since}. ${lineName ? `The ${lineName}` : "The line"} stopped texting them first until they reply to that line.`,
      data: { handle, lineId, linePhone: line?.phone ?? null, lineLabel: line?.label ?? null, sentSinceReply: sent, lastInboundAt },
      dedupeKey: `linechat_quiet:${handle}:${lineId ?? "unknown"}:${lastInboundAt ?? "never"}`,
    },
  ]);
  return NextResponse.json({ ok: true });
}
