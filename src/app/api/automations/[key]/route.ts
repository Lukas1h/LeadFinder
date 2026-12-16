import { NextResponse } from "next/server";
import { requireAppAuth } from "@/lib/appApiAuth";
import { getAutomationByKey } from "@/lib/automations/store";
import { specToYaml } from "@/lib/automations/text";
import { notFound } from "@/app/api/app/v1/helpers";

function decodeKey(raw: string): string {
  try {
    return decodeURIComponent(raw);
  } catch {
    return raw;
  }
}

/** GET /api/automations/[key] — the current spec (JSON), its YAML view and version metadata. */
export async function GET(req: Request, { params }: { params: Promise<{ key: string }> }) {
  const denied = requireAppAuth(req);
  if (denied) return denied;

  const { key } = await params;
  const record = await getAutomationByKey(decodeKey(key));
  if (!record) return notFound();
  const { automation, current } = record;

  return NextResponse.json({
    key: automation.key,
    name: automation.name,
    description: automation.description,
    mode: automation.mode,
    kind: automation.kind,
    engineActive: automation.engineActive,
    current: current
      ? {
          id: current.id,
          version: current.version,
          createdAt: current.createdAt.toISOString(),
          createdBy: current.createdBy,
          note: current.note,
        }
      : null,
    spec: current?.spec ?? null,
    yaml: current ? specToYaml(current.spec) : null,
  });
}
