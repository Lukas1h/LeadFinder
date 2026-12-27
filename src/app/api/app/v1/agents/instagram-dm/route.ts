import { NextResponse } from "next/server";
import { revalidatePath } from "next/cache";
import { requireAppAuth } from "@/lib/appApiAuth";
import { readJson, withErrors } from "../../helpers";
import {
  InstagramDmError,
  logInstagramDm,
  parseInstagramDmInput,
} from "@/lib/instagramDm";
import { agentJson } from "../../serialize";

/**
 * POST /api/app/v1/agents/instagram-dm
 *
 * Called by the scheduled Muse Instagram DM job and by backfills. Finds or
 * creates the agent from the Instagram follow scrape (handle first, else
 * name + brokerage + phone from the bio), attaches the follow-scrape note,
 * and logs each message as an `instagram_dm` interaction with its direction
 * and timestamp. Idempotent: repeating the same payload logs no duplicate
 * profile or history rows.
 *
 * Body:
 * {
 *   handle, name, brokerage, phone, market,
 *   messages: [{ direction: "outbound" | "inbound", text, at?, id? }],
 *   relationshipStatus?, source?: "instagram" | "backfill"
 * }
 * Response: { ok, agent, created, matchedBy, noteAdded, fieldsFilled,
 *             logged, skipped, warnings }
 */
export const POST = withErrors(async (req: Request) => {
  const denied = requireAppAuth(req);
  if (denied) return denied;

  const body = await readJson(req);
  try {
    const input = parseInstagramDmInput(body);
    const result = await logInstagramDm(input);

    revalidatePath("/agents");
    revalidatePath("/");
    revalidatePath("/messaging");
    revalidatePath("/follow-up");

    return NextResponse.json({ ...result, agent: agentJson(result.agent) });
  } catch (err) {
    if (err instanceof InstagramDmError) {
      return NextResponse.json(
        { error: err.message, ...(err.details ?? {}) },
        { status: err.status }
      );
    }
    throw err;
  }
});
