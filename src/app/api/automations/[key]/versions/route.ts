import { revalidatePath } from "next/cache";
import { NextResponse } from "next/server";
import { requireAppAuth } from "@/lib/appApiAuth";
import { getAutomationByKey, saveVersion } from "@/lib/automations/store";
import { parseSpecText } from "@/lib/automations/text";
import { BadBody, notFound, withErrors } from "@/app/api/app/v1/helpers";

function decodeKey(raw: string): string {
  try {
    return decodeURIComponent(raw);
  } catch {
    return raw;
  }
}

async function readJsonBody(req: Request): Promise<Record<string, unknown>> {
  const text = await req.text();
  if (!text.trim()) throw new BadBody("body must be a JSON object");
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    throw new BadBody("invalid JSON body");
  }
  if (value == null || typeof value !== "object" || Array.isArray(value)) {
    throw new BadBody("body must be a JSON object");
  }
  return value as Record<string, unknown>;
}

/**
 * POST /api/automations/[key]/versions — saves a new validated version.
 * Body is `{ text: "<yaml or json>", note? }` or `{ spec: <object>, note? }`.
 * Always records createdBy "agent"; modes are not touched here (or anywhere
 * in this API).
 */
export const POST = withErrors(async (req: Request, { params }: { params: Promise<{ key: string }> }) => {
  const denied = requireAppAuth(req);
  if (denied) return denied;

  const { key: rawKey } = await params;
  const key = decodeKey(rawKey);
  const record = await getAutomationByKey(key);
  if (
    record &&
    (record.automation.kind === "cold_outreach" || record.automation.kind === "first_reply") &&
    record.automation.engineActive
  ) {
    return NextResponse.json(
      { ok: false, error: "Save live routing from the dashboard" },
      { status: 403 }
    );
  }
  const body = await readJsonBody(req);

  let input: unknown;
  if (typeof body.text === "string") {
    const parsed = parseSpecText(body.text);
    if (!parsed.ok) {
      return NextResponse.json(
        { ok: false, error: `YAML: ${parsed.error}`, issues: [{ path: "yaml", message: parsed.error }] },
        { status: 400 }
      );
    }
    input = parsed.value;
  } else if ("spec" in body) {
    input = body.spec;
  } else {
    throw new BadBody("body needs `text` (YAML/JSON string) or `spec` (object)");
  }

  let note: string | null = null;
  if (body.note != null) {
    if (typeof body.note !== "string") throw new BadBody("note must be a string");
    note = body.note;
  }

  const result = await saveVersion(key, input, { note, createdBy: "agent" });
  if (result.error === "Automation not found") return notFound();
  if (result.error || result.issues) {
    return NextResponse.json(
      { ok: false, error: result.error ?? "The spec is invalid", issues: result.issues ?? [] },
      { status: 400 }
    );
  }

  revalidatePath("/automations");
  revalidatePath(`/automations/${encodeURIComponent(key)}`);
  return NextResponse.json({ ok: true, version: result.version });
});
