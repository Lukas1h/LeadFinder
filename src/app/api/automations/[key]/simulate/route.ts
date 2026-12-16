import { NextResponse } from "next/server";
import { requireAppAuth } from "@/lib/appApiAuth";
import type { AutomationKind } from "@/db/schema";
import { simulate } from "@/lib/automations/simulate";
import { getAutomationByKey } from "@/lib/automations/store";
import { parseSpecText } from "@/lib/automations/text";
import { validateSpecFull } from "@/lib/automations/validate";
import { BadBody, notFound, withErrors } from "@/app/api/app/v1/helpers";

function decodeKey(raw: string): string {
  try {
    return decodeURIComponent(raw);
  } catch {
    return raw;
  }
}

/** Reads a JSON body, tolerating an empty one (simulate needs no fields). */
async function readOptionalJson(req: Request): Promise<Record<string, unknown>> {
  const text = await req.text();
  if (!text.trim()) return {};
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
 * POST /api/automations/[key]/simulate — read-only dry run. Uses the body's
 * `text`/`spec` when given, otherwise the automation's current version. Never
 * writes a run or a message; the key is only used to find a stored spec (and
 * its kind). Simulate exists only for follow_up automations.
 */
export const POST = withErrors(async (req: Request, { params }: { params: Promise<{ key: string }> }) => {
  const denied = requireAppAuth(req);
  if (denied) return denied;

  const { key } = await params;
  const record = await getAutomationByKey(decodeKey(key));
  const kind = (record?.automation.kind as AutomationKind | undefined) ?? "follow_up";
  if (kind !== "follow_up") {
    return NextResponse.json(
      { ok: false, error: "Simulate is for follow-up automations; use the equivalence scripts" },
      { status: 400 }
    );
  }

  const body = await readOptionalJson(req);

  let input: unknown;
  if (typeof body.text === "string") {
    const parsed = parseSpecText(body.text);
    if (!parsed.ok) {
      return NextResponse.json({ ok: false, issues: [{ path: "yaml", message: parsed.error }] }, { status: 400 });
    }
    input = parsed.value;
  } else if ("spec" in body) {
    input = body.spec;
  } else {
    if (!record) return notFound();
    if (!record.current) {
      return NextResponse.json({ error: "This automation has no saved version yet" }, { status: 400 });
    }
    input = record.current.spec;
  }

  const validated = await validateSpecFull(input, kind);
  if (!validated.ok || !validated.spec) {
    return NextResponse.json(
      { ok: false, error: validated.issues[0]?.message ?? "The spec is invalid", issues: validated.issues },
      { status: 400 }
    );
  }

  let limit: number | undefined;
  let now: Date | undefined;
  if (body.limit !== undefined) {
    if (typeof body.limit !== "number" || !Number.isInteger(body.limit) || body.limit < 1 || body.limit > 1000) {
      throw new BadBody("limit must be an integer between 1 and 1000");
    }
    limit = body.limit;
  }
  if (body.now !== undefined) {
    if (typeof body.now !== "string") throw new BadBody("now must be an ISO date string");
    const parsed = new Date(body.now);
    if (Number.isNaN(parsed.getTime())) throw new BadBody("now must be an ISO date string");
    now = parsed;
  }

  const result = await simulate(validated.spec, { limit, now });
  return NextResponse.json({ ok: true, result });
});
