import { NextResponse } from "next/server";
import { requireAppAuth } from "@/lib/appApiAuth";
import { listAutomations } from "@/lib/automations/store";

/**
 * GET /api/automations — every automation with its current version metadata.
 * Read-only; mode changes and run decisions are Lukas-only server actions.
 */
export async function GET(req: Request) {
  const denied = requireAppAuth(req);
  if (denied) return denied;

  const records = await listAutomations();
  const automations = records.map(({ automation, current }) => ({
    key: automation.key,
    name: automation.name,
    description: automation.description,
    mode: automation.mode,
    kind: automation.kind,
    engineActive: automation.engineActive,
    version: current?.version ?? null,
    source:
      current && typeof current.spec === "object" && current.spec
        ? ((current.spec.trigger as { source?: string } | undefined)?.source ?? null)
        : null,
    lastEnrolledAt: automation.lastEnrolledAt?.toISOString() ?? null,
    updatedAt: automation.updatedAt.toISOString(),
  }));
  return NextResponse.json({ automations });
}
