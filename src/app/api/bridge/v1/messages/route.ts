import { NextResponse, after } from "next/server";
import { requireBridgeLine } from "@/lib/autoOutreach/bridgeAuth";
import {
  InboxError,
  ingestBridgeMessages,
  pushReplyIfUnseen,
  type BridgeIncomingMessage,
} from "@/lib/imessageInbox";

/**
 * POST /api/bridge/v1/messages — the Mac bridge reporting what Messages sees.
 *
 * Body `{ messages: [{ guid, handle, direction, body, service,
 * hasAttachments, sentAt, deliveredAt, error }] }`, at most 200 rows per call
 * (the bridge's own batch size). Every row is keyed by Apple's guid, so
 * re-sending a poll after a timeout is harmless. Nothing here sends anything;
 * ingestBridgeMessages only stores and credits. A first reply to a cold text is
 * evaluated for the auto-reply pipeline after the ack (next/server after), so
 * the bridge's 10 s poll isn't held by Gemini.
 */

const MAX_MESSAGES = 200;

function bad(error: string): Response {
  return NextResponse.json({ error }, { status: 400 });
}

function isIsoDate(value: unknown): value is string {
  return typeof value === "string" && !Number.isNaN(new Date(value).getTime());
}

/** Shape check before the DB layer: a bridge bug should get a named field, not a 500. */
function parseMessages(value: unknown): BridgeIncomingMessage[] | string {
  if (!Array.isArray(value)) return "messages must be an array";
  if (value.length > MAX_MESSAGES) return `messages must contain at most ${MAX_MESSAGES} rows`;

  const parsed: BridgeIncomingMessage[] = [];
  for (let i = 0; i < value.length; i++) {
    const raw = value[i];
    if (raw == null || typeof raw !== "object" || Array.isArray(raw)) return `messages[${i}] must be an object`;
    const row = raw as Record<string, unknown>;

    if (typeof row.guid !== "string" || !row.guid.trim()) return `messages[${i}].guid is required`;
    if (typeof row.handle !== "string" || !row.handle.trim()) return `messages[${i}].handle is required`;
    if (row.direction !== "in" && row.direction !== "out") return `messages[${i}].direction must be "in" or "out"`;
    if (row.body != null && typeof row.body !== "string") return `messages[${i}].body must be a string or null`;
    if (row.service != null && typeof row.service !== "string") return `messages[${i}].service must be a string or null`;
    if (row.hasAttachments != null && typeof row.hasAttachments !== "boolean") {
      return `messages[${i}].hasAttachments must be a boolean`;
    }
    if (!isIsoDate(row.sentAt)) return `messages[${i}].sentAt must be an ISO date`;
    if (row.deliveredAt != null && !isIsoDate(row.deliveredAt)) {
      return `messages[${i}].deliveredAt must be an ISO date or null`;
    }
    if (row.error != null && !Number.isInteger(row.error)) return `messages[${i}].error must be an integer`;

    parsed.push({
      guid: row.guid.trim(),
      handle: row.handle.trim(),
      direction: row.direction,
      body: (row.body as string | null | undefined) ?? null,
      service: (row.service as string | null | undefined) ?? null,
      hasAttachments: row.hasAttachments === true,
      sentAt: row.sentAt,
      deliveredAt: (row.deliveredAt as string | null | undefined) ?? null,
      error: (row.error as number | undefined) ?? 0,
    });
  }
  return parsed;
}

export async function POST(req: Request) {
  const auth = await requireBridgeLine(req);
  if (auth instanceof Response) return auth;

  let body: unknown;
  try {
    body = await req.json();
  } catch {
    return bad("body must be JSON");
  }
  if (body == null || typeof body !== "object" || Array.isArray(body)) return bad("body must be a JSON object");

  const parsed = parseMessages((body as Record<string, unknown>).messages);
  if (typeof parsed === "string") return bad(parsed);

  try {
    const result = await ingestBridgeMessages(auth, parsed);
    if (result.autoReplies.length > 0) {
      // Gemini reads/picks are slow; the bridge only waits 10 s for this poll.
      // Evaluate the first replies after the ack, on the server's own budget.
      // The "{name} replied" push is decided here too: a burst the run handled
      // was marked seen and stays quiet; the trigger's own "Reply needs you" /
      // "Reply ready to approve" already cover flagged/awaiting runs.
      after(async () => {
        const { evaluateInboundReply } = await import("@/lib/autoReply/trigger");
        for (const pending of result.autoReplies) {
          let notifyReply = true;
          try {
            const outcome = await evaluateInboundReply(pending);
            notifyReply = outcome.notifyReply;
          } catch (err) {
            // Evaluation crashed before deciding: the reply still needs Lukas,
            // so fall through to the generic push rather than staying silent.
            console.error("auto-reply evaluation failed", pending.line.id, pending.messageId, err);
          }
          if (!notifyReply) continue;
          try {
            await pushReplyIfUnseen(pending);
          } catch (err) {
            console.error("iMessage reply push failed", pending.line.id, pending.messageId, err);
          }
        }
      });
    }
    return NextResponse.json({ ok: true, stored: result.stored });
  } catch (err) {
    if (err instanceof InboxError) return NextResponse.json({ error: err.message }, { status: err.status });
    throw err;
  }
}
