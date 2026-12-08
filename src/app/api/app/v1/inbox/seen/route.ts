import { NextResponse } from "next/server";
import { requireAppAuth } from "@/lib/appApiAuth";
import { InboxError, markThreadSeen } from "@/lib/imessageInbox";
import { badRequest, isUuid, readJson, requiredString, withErrors } from "../../helpers";

/**
 * POST /api/app/v1/inbox/seen — opening a conversation clears its unread
 * count. Body `{ line, handle }`; returns how many inbound rows changed.
 */
export const POST = withErrors(async (req: Request) => {
  const denied = requireAppAuth(req);
  if (denied) return denied;

  const body = await readJson(req);
  const line = requiredString(body.line, "line");
  const handle = requiredString(body.handle, "handle");
  if (!isUuid(line)) return badRequest("line must be a uuid");

  try {
    const seen = await markThreadSeen(line, handle);
    return NextResponse.json({ ok: true, seen });
  } catch (err) {
    if (err instanceof InboxError) return NextResponse.json({ error: err.message }, { status: err.status });
    throw err;
  }
});
