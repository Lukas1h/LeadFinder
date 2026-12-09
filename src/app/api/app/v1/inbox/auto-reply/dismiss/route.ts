import { NextResponse } from "next/server";
import { requireAppAuth } from "@/lib/appApiAuth";
import { dismissRun } from "@/lib/autoReply/actions";
import { badRequest, isUuid, readJson, requiredString, withErrors } from "../../../helpers";

/**
 * POST /api/app/v1/inbox/auto-reply/dismiss — body `{ runId }`, the run from
 * GET ../auto-reply. Same server function as the web inbox's card.
 */
export const POST = withErrors(async (req: Request) => {
  const denied = requireAppAuth(req);
  if (denied) return denied;

  const body = await readJson(req);
  const runId = requiredString(body.runId, "runId");
  if (!isUuid(runId)) return badRequest("runId must be a uuid");

  const res = await dismissRun(runId);
  if (res.error) return badRequest(res.error);
  return NextResponse.json({ ok: true });
});
