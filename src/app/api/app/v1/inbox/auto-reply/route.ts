import { NextResponse } from "next/server";
import { requireAppAuth } from "@/lib/appApiAuth";
import { getInboxReplyRun } from "@/app/auto-replies/data";
import { badRequest, isUuid } from "../../helpers";

/**
 * GET /api/app/v1/inbox/auto-reply?line=&h=
 *
 * The auto-reply engine's view of one conversation, the same run the web
 * inbox's card shows (docs/AGENT-GUIDE.md "Auto replies"): the newest
 * reply_run for this line + handle when it is `awaiting_approval`, `flagged`
 * or `shadow`, else `{ run: null }`. `chosen` is the picked candidate's
 * rendered steps — exactly what approving would send.
 */
export async function GET(req: Request) {
  const denied = requireAppAuth(req);
  if (denied) return denied;

  const params = new URL(req.url).searchParams;
  const line = params.get("line")?.trim() ?? "";
  const handle = params.get("h")?.trim() ?? "";
  if (!isUuid(line)) return badRequest("line must be a uuid");
  if (!handle) return badRequest("h is required");

  const run = await getInboxReplyRun(line, handle);
  if (!run) return NextResponse.json({ run: null });
  const chosen = run.chosenIndex != null ? (run.candidates[run.chosenIndex] ?? null) : null;
  return NextResponse.json({
    run: {
      id: run.id,
      status: run.status,
      mode: run.mode,
      intent: run.intent,
      confidence: run.confidence,
      aiReason: run.aiReason,
      flagReason: run.flagReason,
      createdAt: run.createdAt,
      scheduledFor: run.scheduledFor,
      chosen: chosen ? { label: chosen.label, steps: chosen.steps } : null,
    },
  });
}
