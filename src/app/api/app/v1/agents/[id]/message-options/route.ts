import { NextResponse } from "next/server";
import { requireAppAuth } from "@/lib/appApiAuth";
import { getAgentLeadOptions } from "@/lib/newAgents";
import { isUuid, notFound, withErrors } from "../../../helpers";

/**
 * The contact sheet's templates for a listing-less agent lead (the Leads
 * page's "Newly licensed" cards), in the same shape as
 * /listings/:id/message-options: the section's templates (the first
 * recommended), then Blank. 404 when the agent has no card any more.
 */
export const GET = withErrors(async (req: Request, { params }: { params: Promise<{ id: string }> }) => {
  const denied = requireAppAuth(req);
  if (denied) return denied;

  const { id } = await params;
  if (!isUuid(id)) return notFound();

  const presets = await getAgentLeadOptions(id);
  if (presets.length === 0) return notFound();
  return NextResponse.json({ presets });
});
