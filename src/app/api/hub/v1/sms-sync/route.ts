import { NextResponse } from "next/server";
import { requireHubHost } from "@/lib/phoneHub/hubAuth";
import { runSmsSync, SmsSyncError, type SmsSyncInput, type SmsSyncMessage } from "@/lib/smsSync";

/**
 * POST /api/hub/v1/sms-sync — the phone hub reporting one phone's nightly
 * sms.db backup check (bridge/hub/lib/smssync.mjs). Matches the backup's
 * messages against LeadFinder's own rows and records one sms_sync bridge
 * event; never stores non-agent texts. Validation errors name the field so a
 * hub bug gets a useful 400 rather than a 500.
 */

const MAX_MESSAGES = 5000;

function bad(error: string): Response {
  return NextResponse.json({ error }, { status: 400 });
}

function isIsoDate(value: unknown): value is string {
  return typeof value === "string" && !Number.isNaN(new Date(value).getTime());
}

function parseMessages(value: unknown): SmsSyncMessage[] | string {
  if (!Array.isArray(value)) return "messages must be an array";
  if (value.length > MAX_MESSAGES) return `messages must contain at most ${MAX_MESSAGES} rows`;

  const parsed: SmsSyncMessage[] = [];
  for (let i = 0; i < value.length; i++) {
    const raw = value[i];
    if (raw == null || typeof raw !== "object" || Array.isArray(raw)) return `messages[${i}] must be an object`;
    const row = raw as Record<string, unknown>;

    if (typeof row.guid !== "string" || !row.guid.trim()) return `messages[${i}].guid is required`;
    if (typeof row.handle !== "string" || !row.handle.trim()) return `messages[${i}].handle is required`;
    if (row.direction !== "in" && row.direction !== "out") return `messages[${i}].direction must be "in" or "out"`;
    if (row.text != null && typeof row.text !== "string") return `messages[${i}].text must be a string or null`;
    if (!isIsoDate(row.at)) return `messages[${i}].at must be an ISO date`;
    if (row.deliveredAt != null && !isIsoDate(row.deliveredAt)) {
      return `messages[${i}].deliveredAt must be an ISO date or null`;
    }
    if (row.service != null && typeof row.service !== "string") {
      return `messages[${i}].service must be a string or null`;
    }
    if (row.error != null && !Number.isInteger(row.error)) return `messages[${i}].error must be an integer`;
    if (row.hasAttachments != null && typeof row.hasAttachments !== "boolean") {
      return `messages[${i}].hasAttachments must be a boolean`;
    }

    parsed.push({
      guid: row.guid.trim(),
      handle: row.handle.trim(),
      direction: row.direction,
      text: (row.text as string | null | undefined) ?? null,
      at: row.at,
      deliveredAt: (row.deliveredAt as string | null | undefined) ?? null,
      service: (row.service as string | null | undefined) ?? null,
      error: (row.error as number | undefined) ?? 0,
      hasAttachments: row.hasAttachments === true,
    });
  }
  return parsed;
}

export async function POST(req: Request) {
  const auth = await requireHubHost(req);
  if (auth instanceof Response) return auth;

  let body: unknown;
  try {
    body = await req.json();
  } catch {
    return bad("body must be JSON");
  }
  if (body == null || typeof body !== "object" || Array.isArray(body)) return bad("body must be a JSON object");
  const raw = body as Record<string, unknown>;

  if (typeof raw.phoneId !== "string" || !raw.phoneId.trim()) return bad("phoneId is required");
  if (raw.udid != null && typeof raw.udid !== "string") return bad("udid must be a string");
  if (typeof raw.ok !== "boolean") return bad("ok must be a boolean");
  if (raw.error != null && typeof raw.error !== "string") return bad("error must be a string");
  if (raw.backupStartedAt != null && !isIsoDate(raw.backupStartedAt)) {
    return bad("backupStartedAt must be an ISO date");
  }
  if (!isIsoDate(raw.backupFinishedAt)) return bad("backupFinishedAt must be an ISO date");
  if (!isIsoDate(raw.since)) return bad("since must be an ISO date");

  const messages = parseMessages(raw.messages);
  if (typeof messages === "string") return bad(messages);

  const input: SmsSyncInput = {
    phoneId: raw.phoneId.trim(),
    udid: typeof raw.udid === "string" && raw.udid.trim() ? raw.udid.trim() : undefined,
    ok: raw.ok,
    error: typeof raw.error === "string" ? raw.error : undefined,
    backupStartedAt: (raw.backupStartedAt as string | undefined) ?? undefined,
    backupFinishedAt: raw.backupFinishedAt,
    since: raw.since,
    messages,
  };

  try {
    const result = await runSmsSync(auth.id, input);
    return NextResponse.json(result);
  } catch (err) {
    if (err instanceof SmsSyncError) return NextResponse.json({ error: err.message }, { status: err.status });
    throw err;
  }
}
