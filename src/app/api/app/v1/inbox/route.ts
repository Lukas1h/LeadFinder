import { NextResponse } from "next/server";
import { requireAppAuth } from "@/lib/appApiAuth";
import { conversationRouteForPhone, listConversations } from "@/lib/imessageInbox";
import { badRequest, isUuid } from "../helpers";

/**
 * GET /api/app/v1/inbox[?line=] — the iPhone inbox.
 *
 * `cold` ("Cold & declined agents") is every agent conversation that has never
 * had an inbound message (the automated texts that got no reply) plus every one
 * whose agent is declined, newest 50; `other` ("Other chats") is every
 * conversation with no linked agent (friends/warm-up/own numbers), newest
 * first; `conversations` is every other agent conversation with at least one
 * reply, newest first. Each row is one (line, handle),
 * aggregated in SQL, with a 80-character preview rather than full bodies.
 *
 * `?phone=` answers a different question for the iPhone's compose sheet: which
 * bridge line (if any) already talks to this number, so the text goes out from
 * that conversation instead of from the phone. `{ lineId, linePhone, handle }`
 * or `{ lineId: null }`.
 */
export async function GET(req: Request) {
  const denied = requireAppAuth(req);
  if (denied) return denied;

  const params = new URL(req.url).searchParams;
  if (params.has("phone")) {
    return NextResponse.json(await conversationRouteForPhone(params.get("phone") ?? ""));
  }

  const line = params.get("line")?.trim() || null;
  if (line && !isUuid(line)) return badRequest("line must be a uuid");

  return NextResponse.json(await listConversations({ lineId: line ?? undefined }));
}
