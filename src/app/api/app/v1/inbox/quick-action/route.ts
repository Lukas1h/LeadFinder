import { NextResponse } from "next/server";
import { requireAppAuth } from "@/lib/appApiAuth";
import { sendThreadQuickAction } from "@/lib/inboxActions";
import { InboxError } from "@/lib/imessageInbox";
import { badRequest, isUuid, optionalString, readJson, requiredString, withErrors } from "../../helpers";

/**
 * POST /api/app/v1/inbox/quick-action — one of a thread's `replyTools.quickActions`.
 *
 * Body `{ line, handle, presetId, email? }`. An email quick action **sends
 * real email** (only called from the app's confirm UI); a text/link queues a
 * manual outbox row and returns its id. `email` overrides the address on file.
 */
export const POST = withErrors(async (req: Request) => {
  const denied = requireAppAuth(req);
  if (denied) return denied;

  const body = await readJson(req);
  const line = requiredString(body.line, "line");
  const handle = requiredString(body.handle, "handle");
  const presetId = requiredString(body.presetId, "presetId");
  const email = optionalString(body.email, "email");

  if (!isUuid(line)) return badRequest("line must be a uuid");
  if (!isUuid(presetId)) return badRequest("presetId must be a uuid");

  try {
    const result = await sendThreadQuickAction(line, handle, presetId, { email });
    return NextResponse.json({ ok: true, ...result });
  } catch (err) {
    if (err instanceof InboxError) return NextResponse.json({ error: err.message }, { status: err.status });
    throw err;
  }
});
