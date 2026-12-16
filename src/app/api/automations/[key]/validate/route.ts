import { NextResponse } from "next/server";
import { requireAppAuth } from "@/lib/appApiAuth";
import type { AutomationKind } from "@/db/schema";
import { getAutomationByKey } from "@/lib/automations/store";
import { parseSpecText } from "@/lib/automations/text";
import { validateSpecFull } from "@/lib/automations/validate";
import { BadBody, readJson, withErrors } from "@/app/api/app/v1/helpers";

function decodeKey(raw: string): string {
  try {
    return decodeURIComponent(raw);
  } catch {
    return raw;
  }
}

/**
 * POST /api/automations/[key]/validate — checks a candidate spec without
 * saving it. Body is `{ text: "<yaml or json>" }` or `{ spec: <object> }`.
 * Validation uses the stored automation's kind when the key exists (default
 * follow_up), so any key is still accepted while drafting a new spec.
 */
export const POST = withErrors(async (req: Request, { params }: { params: Promise<{ key: string }> }) => {
  const denied = requireAppAuth(req);
  if (denied) return denied;

  const body = await readJson(req);
  let input: unknown;
  if (typeof body.text === "string") {
    const parsed = parseSpecText(body.text);
    if (!parsed.ok) {
      return NextResponse.json({ ok: false, issues: [{ path: "yaml", message: parsed.error }] });
    }
    input = parsed.value;
  } else if ("spec" in body) {
    input = body.spec;
  } else {
    throw new BadBody("body needs `text` (YAML/JSON string) or `spec` (object)");
  }

  const { key } = await params;
  const record = await getAutomationByKey(decodeKey(key));
  const kind = (record?.automation.kind as AutomationKind | undefined) ?? "follow_up";
  const result = await validateSpecFull(input, kind);
  return NextResponse.json({ ok: result.ok, issues: result.issues });
});
