import { NextResponse } from "next/server";
import { requireAppAuth } from "@/lib/appApiAuth";
import { getThread, InboxError } from "@/lib/imessageInbox";
import { badRequest, isUuid } from "../../helpers";

/**
 * GET /api/app/v1/inbox/thread?line=&h=&before=
 *
 * Oldest → newest (at most 100 messages), plus the manual outbox rows that
 * haven't been picked up by the bridge yet, as pending bubbles. `before`
 * pages backwards through an older conversation.
 */
export async function GET(req: Request) {
  const denied = requireAppAuth(req);
  if (denied) return denied;

  const params = new URL(req.url).searchParams;
  const line = params.get("line")?.trim() ?? "";
  const handle = params.get("h")?.trim() ?? "";
  const before = params.get("before")?.trim() || undefined;

  if (!isUuid(line)) return badRequest("line must be a uuid");
  if (!handle) return badRequest("h is required");
  if (before && Number.isNaN(new Date(before).getTime())) return badRequest("before must be an ISO date");

  try {
    return NextResponse.json(await getThread(line, handle, { before }));
  } catch (err) {
    if (err instanceof InboxError) return NextResponse.json({ error: err.message }, { status: err.status });
    throw err;
  }
}
