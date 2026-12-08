import { NextResponse } from "next/server";
import { requireAppAuth } from "@/lib/appApiAuth";
import { InboxError, queueManualText } from "@/lib/imessageInbox";
import { badRequest, isUuid, readJson, requiredString, withErrors } from "../../helpers";

/**
 * POST /api/app/v1/inbox/send — type a text from a bridge line.
 *
 * Body `{ line, handle, text }`. Queueing is all this does: the line's Mac
 * bridge picks the pending manual row up on its next poll (about 10 s). No
 * cold-outreach pacing applies to a text Lukas wrote himself.
 */
export const POST = withErrors(async (req: Request) => {
  const denied = requireAppAuth(req);
  if (denied) return denied;

  const body = await readJson(req);
  const line = requiredString(body.line, "line");
  const handle = requiredString(body.handle, "handle");
  const text = requiredString(body.text, "text");

  if (!isUuid(line)) return badRequest("line must be a uuid");

  try {
    const id = await queueManualText(line, handle, text);
    return NextResponse.json({ ok: true, id });
  } catch (err) {
    if (err instanceof InboxError) return NextResponse.json({ error: err.message }, { status: err.status });
    throw err;
  }
});
