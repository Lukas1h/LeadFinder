import { NextResponse } from "next/server";
import { requireAppAuth } from "@/lib/appApiAuth";
import {
  InboxError,
  queueManualText,
  type ManualTextAttachmentInput,
} from "@/lib/imessageInbox";
import {
  BadBody,
  badRequest,
  isUuid,
  optionalString,
  readJson,
  requiredString,
  withErrors,
} from "../../helpers";

// Base64 of a few photos is megabytes; give the upload room on Vercel.
export const maxDuration = 60;

const MAX_TEXT_PARTS = 20;

/** `parts` is the whole rendered message list; each entry is one text. */
function parseParts(value: unknown): string[] | null {
  if (value == null) return null;
  if (!Array.isArray(value)) throw new BadBody("parts must be an array");
  if (value.length < 1 || value.length > MAX_TEXT_PARTS) {
    throw new BadBody(`parts must have 1 to ${MAX_TEXT_PARTS} messages`);
  }
  return value.map((raw, index) => {
    if (typeof raw !== "string") throw new BadBody(`parts[${index}] must be a string`);
    const part = raw.trim();
    if (!part) throw new BadBody(`parts[${index}] must not be empty`);
    if (part.length > 2000) throw new BadBody(`parts[${index}] must be 2000 characters or fewer`);
    return part;
  });
}

function parseAttachments(value: unknown): ManualTextAttachmentInput[] {
  if (value == null) return [];
  if (!Array.isArray(value)) throw new BadBody("attachments must be an array");
  return value.map((raw, index) => {
    if (raw == null || typeof raw !== "object" || Array.isArray(raw)) {
      throw new BadBody(`attachments[${index}] must be an object`);
    }
    const row = raw as Record<string, unknown>;
    return {
      name: requiredString(row.name, `attachments[${index}].name`),
      contentType: optionalString(row.contentType, `attachments[${index}].contentType`),
      data: requiredString(row.data, `attachments[${index}].data`),
    };
  });
}

/**
 * POST /api/app/v1/inbox/send — type a text from a bridge line.
 *
 * Body `{ line, handle, text? | parts?, attachments?, followUpFeed?, callerRecords? }`, where
 * `parts` is the full rendered message list (1–20 messages; the server splits any inline link into
 * its own text) and each attachment is
 * `{ name, contentType?, data }` (base64). Queueing is all this does: the
 * line's Mac bridge picks the pending manual row up on its next poll (about
 * 10 s), then fetches any files one at a time from
 * /api/bridge/v1/attachment. No cold-outreach pacing applies.
 *
 * A file-only upload isn't allowed: the bridge needs at least one text part.
 */
export const POST = withErrors(async (req: Request) => {
  const denied = requireAppAuth(req);
  if (denied) return denied;

  const body = await readJson(req);
  const line = requiredString(body.line, "line");
  const handle = requiredString(body.handle, "handle");
  const text = optionalString(body.text, "text") ?? "";
  const parts = parseParts(body.parts);
  const attachments = parseAttachments(body.attachments);

  if (!isUuid(line)) return badRequest("line must be a uuid");
  if (!parts && !text && attachments.length === 0) return badRequest("text is required");

  try {
    // `callerRecords`: the iPhone compose sheet's caller books the send itself
    // (like after the Messages sheet), so ingest won't log it again.
    // `followUpFeed`: the Follow Up feed it came from, credited on ingest.
    const id = await queueManualText(line, handle, text, undefined, attachments, {
      followUpFeed: optionalString(body.followUpFeed, "followUpFeed"),
      callerRecords: body.callerRecords === true,
      parts,
    });
    return NextResponse.json({ ok: true, id });
  } catch (err) {
    if (err instanceof InboxError) return NextResponse.json({ error: err.message }, { status: err.status });
    throw err;
  }
});
