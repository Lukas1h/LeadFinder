import { NextResponse } from "next/server";
import { requireAppAuth } from "@/lib/appApiAuth";
import { parseSpecText } from "@/lib/automations/text";
import { validateSpecFull } from "@/lib/automations/validate";
import { BadBody, readJson, withErrors } from "@/app/api/app/v1/helpers";

/**
 * POST /api/automations/[key]/validate — checks a candidate spec without
 * saving it. Body is `{ text: "<yaml or json>" }` or `{ spec: <object> }`.
 * Validation doesn't depend on the stored automation, so any key is accepted
 * (useful while drafting a new spec).
 */
export const POST = withErrors(async (req: Request) => {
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

  const result = await validateSpecFull(input);
  return NextResponse.json({ ok: result.ok, issues: result.issues });
});
