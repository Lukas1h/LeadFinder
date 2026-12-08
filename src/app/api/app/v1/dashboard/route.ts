import { NextResponse } from "next/server";
import { requireAppAuth } from "@/lib/appApiAuth";
import { getMarketPerformance, REPLY_SAMPLE, REPLY_SETTLE_HOURS } from "@/lib/marketPerformance";

/**
 * GET /api/app/v1/dashboard — the iPhone Home dashboard's market card
 * (lib/marketPerformance.ts): per market, cold texts sent, the reply rate over
 * the last 100 settled texts and the same a week ago, and for automated
 * markets the line's status in the /auto-outreach shape (queue ≤ 1 entry).
 * Dates are ISO strings.
 */
export async function GET(req: Request) {
  const denied = requireAppAuth(req);
  if (denied) return denied;

  const markets = await getMarketPerformance();
  return NextResponse.json({
    replySample: REPLY_SAMPLE,
    replySettleHours: REPLY_SETTLE_HOURS,
    markets: markets.map((m) => ({
      ...m,
      auto: m.auto
        ? {
            ...m.auto,
            line: m.auto.line
              ? { ...m.auto.line, lastSeenAt: m.auto.line.lastSeenAt?.toISOString() ?? null }
              : null,
            nextSendAt: m.auto.nextSendAt?.toISOString() ?? null,
            nextWindowStart: m.auto.nextWindowStart?.toISOString() ?? null,
          }
        : null,
    })),
  });
}
