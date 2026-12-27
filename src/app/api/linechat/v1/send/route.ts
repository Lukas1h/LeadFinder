import { NextResponse } from "next/server";
import { getChatContacts, getLinePhones, LineChatSendError, queueLineChatTexts, requireLineChat } from "@/lib/lineChat";

/**
 * Queue a line-chat answer: POST { lineId, to, texts: string[] (1–5), delaysMs?: number[] }.
 * `to` must be a line-chat friend (lib/lineChat.ts LINECHAT_CONTACTS) or
 * another line — anything else is refused, so this can never text an agent. Each text becomes one warm-up outbox row,
 * sent in order: text i waits delaysMs[i] (0–20 s, default 0 for the first
 * and 4 s after) via `send_after`.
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
  // Only the line-chat friends or another line — never anyone else, so never an agent.
  const allowed = [...(await getChatContacts()), ...(await getLinePhones())];
  if (!allowed.includes(to)) return NextResponse.json({ error: "to must be a line-chat friend or a line" }, { status: 403 });
  if (!/^[0-9a-f-]{36}$/i.test(lineId)) return NextResponse.json({ error: "lineId required" }, { status: 400 });
  if (texts.length < 1 || texts.length > 5) return NextResponse.json({ error: "texts: 1 to 5 strings" }, { status: 400 });
  if (texts.some((t) => t.length > 700)) return NextResponse.json({ error: "a text is over 700 characters" }, { status: 400 });
  const delays = texts.map((_, i) => {
    const raw = Array.isArray(body.delaysMs) ? Number(body.delaysMs[i]) : NaN;
    return Number.isFinite(raw) ? raw : i === 0 ? 0 : 4000;
  });

  try {
    const queued = await queueLineChatTexts(lineId, to, texts, delays);
    return NextResponse.json({ ok: true, queued });
  } catch (err) {
    if (err instanceof LineChatSendError) return NextResponse.json({ error: err.message }, { status: err.status });
    throw err;
  }
}
