import { NextResponse } from "next/server";
import {
  chatRecipientKind,
  enableChatContact,
  LineChatSendError,
  normalizeChatPhone,
  queueLineChatTexts,
  requireLineChat,
} from "@/lib/lineChat";

/**
 * The line-chat personas' `send_text` tool endpoint (bridge/linechat/
 * harness.mjs): POST { lineId, to, text, enableChatMode? }.
 *
 * A persona may only text from the line it is chatting on (the caller pins
 * lineId) to people chat mode is enabled for. Texting someone new takes two
 * steps on purpose: without `enableChatMode` an unknown number gets
 * `needsConfirmation` back (the persona asks its human first); only a second
 * call with `enableChatMode: true` — after that human said yes — enables chat
 * mode for the number (persisted in linechat_contacts) and sends. Numbers
 * that belong to real-estate agents in the database, and the lines' own
 * numbers, are refused outright, enabled or not.
 */
export async function POST(req: Request) {
  const denied = requireLineChat(req);
  if (denied) return denied;

  let body: { lineId?: unknown; to?: unknown; text?: unknown; enableChatMode?: unknown };
  try {
    body = await req.json();
  } catch {
    return NextResponse.json({ error: "invalid JSON" }, { status: 400 });
  }

  const lineId = typeof body.lineId === "string" ? body.lineId : "";
  const text = typeof body.text === "string" ? body.text.trim() : "";
  const to = normalizeChatPhone(body.to);
  if (!to) return NextResponse.json({ error: "to must be a phone number" }, { status: 400 });
  if (!text || text.length > 700) return NextResponse.json({ error: "text is required (700 chars max)" }, { status: 400 });
  if (!/^[0-9a-f-]{36}$/i.test(lineId)) return NextResponse.json({ error: "lineId required" }, { status: 400 });

  const kind = await chatRecipientKind(to);
  if (kind === "agent") {
    return NextResponse.json(
      { ok: false, error: `${to} belongs to a real-estate agent in the database — chat texts can't go to agents` },
      { status: 403 }
    );
  }
  if (kind === "line") {
    return NextResponse.json({ ok: false, error: `${to} is one of the lines' own numbers` }, { status: 400 });
  }

  let enabled = kind === "contact";
  if (!enabled) {
    if (body.enableChatMode !== true) {
      return NextResponse.json({
        ok: false,
        needsConfirmation: true,
        message:
          `${to} isn't set up for chat mode and none of your lines have ever texted them. ` +
          `Don't send anything yet — ask your human: "They're not in the database and I've never texted them before. ` +
          `Is it okay if we enable chat mode with them?" Only call again with enableChatMode=true after they say yes.`,
      });
    }
    await enableChatContact(to);
    enabled = true;
  }

  try {
    const queued = await queueLineChatTexts(lineId, to, [text], [0]);
    return NextResponse.json({ ok: true, queued, enabled });
  } catch (err) {
    if (err instanceof LineChatSendError) return NextResponse.json({ error: err.message }, { status: err.status });
    throw err;
  }
}
