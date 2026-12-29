import { NextRequest, NextResponse } from "next/server";
import { eq } from "drizzle-orm";
import { db } from "@/db";
import { agentDashboards } from "@/db/schema";
import { AGENT_SESSION_COOKIE, readAgentSession } from "@/lib/agentSession";
import { buildBookingMenu } from "@/lib/bookingMenu";
import { resolveBookingPricing } from "@/lib/bookingRequests";

const NO_STORE = { "Cache-Control": "no-store" };

/**
 * The booking form's menu and prices for a typed address (or ?p= / ?a= / ?t=).
 * Prices are resolved by resolveBookingPricing, the same code submit charges from.
 */
export async function GET(req: NextRequest) {
  const sp = req.nextUrl.searchParams;
  const value = (key: string) => sp.get(key)?.trim() || null;
  const p = value("p");
  const a = value("a");
  const t = value("t");
  const address = sp.get("address") ?? null;
  try {
    let agentId: string | null = null;
    if (t) {
      const [dashboard] = await db
        .select({ agentId: agentDashboards.agentId })
        .from(agentDashboards)
        .where(eq(agentDashboards.token, t))
        .limit(1);
      if (!dashboard) return NextResponse.json({ ok: false, error: "Not found." }, { status: 404, headers: NO_STORE });
      agentId = dashboard.agentId;
    } else {
      agentId = readAgentSession(req.cookies.get(AGENT_SESSION_COOKIE)?.value);
    }
    const pricing = await resolveBookingPricing({ p, a, agentId, address });
    const menu = buildBookingMenu({
      area: pricing.area,
      marketKey: pricing.marketKey,
      prices: pricing.prices,
      menu: pricing.menu,
    });
    return NextResponse.json({ ok: true, menu }, { headers: NO_STORE });
  } catch (err) {
    console.error("booking menu failed", err);
    return NextResponse.json({ ok: false, error: "Something went wrong. Please try again." }, { status: 500, headers: NO_STORE });
  }
}
