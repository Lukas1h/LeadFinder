import { NextResponse } from "next/server";
import { getChatContacts, getLinePhones, requireLineChat } from "@/lib/lineChat";
import { recentThread } from "@/lib/lineChatThread";

/**
 * One line-chat conversation (the daemon reads it before writing an opener):
 * the last 12 texts between the line and a friend or another line, oldest first.
 * GET /api/linechat/v1/thread?lineId=<uuid>&handle=+1…
 */
export async function GET(req: Request) {
  const denied = requireLineChat(req);
  if (denied) return denied;
  const params = new URL(req.url).searchParams;
  const lineId = params.get("lineId") ?? "";
  const handle = (params.get("handle") ?? "").trim();
  if (!/^[0-9a-f-]{36}$/i.test(lineId)) return NextResponse.json({ error: "lineId required" }, { status: 400 });
  const allowed = [...(await getChatContacts()), ...(await getLinePhones())];
  if (!allowed.includes(handle)) return NextResponse.json({ error: "handle must be a friend or a line" }, { status: 403 });
  return NextResponse.json({ messages: await recentThread(lineId, handle) });
}
