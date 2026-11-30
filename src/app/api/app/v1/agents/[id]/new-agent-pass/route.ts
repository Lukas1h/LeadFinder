import { NextResponse } from "next/server";
import { requireAppAuth } from "@/lib/appApiAuth";
import { passNewAgent } from "@/lib/newAgents";
import { isUuid, notFound, withErrors } from "../../../helpers";

/**
 * Pass on a "Newly licensed" card — the app's equivalent of the card's Pass
 * button (src/lib/newAgents.ts passNewAgent): agents.newAgentPassedAt = now,
 * which takes the card off the Leads page's section for good.
 */
export const POST = withErrors(async (req: Request, { params }: { params: Promise<{ id: string }> }) => {
  const denied = requireAppAuth(req);
  if (denied) return denied;

  const { id } = await params;
  if (!isUuid(id)) return notFound();

  await passNewAgent(id);
  return NextResponse.json({ ok: true });
});
