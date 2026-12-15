import { NextResponse } from "next/server";
import { requireAppAuth } from "@/lib/appApiAuth";
import { getAutoOutreachStatus } from "@/lib/autoOutreach/status";

/**
 * GET /api/app/v1/auto-outreach?market=sacramento — the Leads tab's
 * automation panel for one market: its line (null = the market isn't
 * automated; show the normal sections), today's count and cap, the sending
 * state, and the queue. Dates are ISO strings. See lib/autoOutreach/status.ts.
 */
export async function GET(req: Request) {
  const denied = requireAppAuth(req);
  if (denied) return denied;

  const market = new URL(req.url).searchParams.get("market")?.trim();
  if (!market) return NextResponse.json({ error: "market required" }, { status: 400 });

  const status = await getAutoOutreachStatus(market);
  return NextResponse.json({
    line: status.line
      ? { ...status.line, lastSeenAt: status.line.lastSeenAt?.toISOString() ?? null }
      : null,
    sentToday: status.sentToday,
    cap: status.cap,
    state: status.state,
    nextSendAt: status.nextSendAt?.toISOString() ?? null,
    nextWindowStart: status.nextWindowStart?.toISOString() ?? null,
    held: status.held
      ? { reason: status.held.reason, until: status.held.until.toISOString() }
      : null,
    health: status.health,
    queue: status.queue,
  });
}
