import { NextResponse } from "next/server";
import { recordBridgeEvents } from "@/lib/bridgeEvents";
import { getChatContacts, requireLineChat } from "@/lib/lineChat";
import { LUKAS_PHONE_541 } from "@/lib/lukasPhones";

function fmt(phone: string): string {
  const d = phone.replace(/\D/g, "").slice(-10);
  return d.length === 10 ? `(${d.slice(0, 3)}) ${d.slice(3, 6)}-${d.slice(6)}` : phone;
}

/**
 * A line-chat friend stopped replying: the daemon sent them 2 texts (from any
 * line) since their last text, so it stops texting them first until they write
 * again, and Lukas checks on it. One `linechat_quiet` bridge event per quiet
 * streak (dedupe by the friend's last inbound time), shown in the activity feed.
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

  await recordBridgeEvents([
    {
      kind: "linechat_quiet",
      severity: "warn",
      at: new Date(),
      lineId,
      title: `${who} isn't replying to the lines`,
      detail: `${sent} texts from the lines without a reply${lastInboundAt ? ` since ${new Date(lastInboundAt).toLocaleString("en-US", { timeZone: "America/Los_Angeles", month: "short", day: "numeric", hour: "numeric", minute: "2-digit" })}` : ""}. Line chat stopped texting them first until they text back.`,
      data: { handle, sentSinceReply: sent, lastInboundAt },
      dedupeKey: `linechat_quiet:${handle}:${lastInboundAt ?? "never"}`,
    },
  ]);
  return NextResponse.json({ ok: true });
}
