import { NextRequest, NextResponse } from "next/server";
import { eq } from "drizzle-orm";
import { db } from "@/db";
import { agentDashboards, agents, type DashboardAgentDetails } from "@/db/schema";
import { effectiveDashboardAgent } from "@/lib/agentDashboard";
import { AGENT_SESSION_COOKIE, readAgentSession } from "@/lib/agentSession";
import { submitBookingRequest } from "@/lib/bookingRequests";

/**
 * The booking form's submit (src/app/book, lib/bookingRequests.ts). Public:
 * on r.lukashahn.media directly, and on lukashahn.media through the main
 * site's rewrite. `website` is a honeypot: bots fill it, people never see it.
 */
export async function POST(req: NextRequest) {
  let body: Record<string, unknown>;
  try {
    body = await req.json();
  } catch {
    return NextResponse.json({ ok: false, error: "Bad request." }, { status: 400 });
  }
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    return NextResponse.json({ ok: false, error: "Bad request." }, { status: 400 });
  }
  if (typeof body.website === "string" && body.website.trim()) return NextResponse.json({ ok: true, firstName: null, items: [] });
  const str = (v: unknown) => (typeof v === "string" ? v : "");
  const arr = (v: unknown, max = 31) => (Array.isArray(v) ? v.filter((x): x is string => typeof x === "string").slice(0, max) : []);
  const num = (v: unknown) => (typeof v === "number" && Number.isFinite(v) ? v : null);
  const t = str(body.t).trim() || null;
  try {
    let agentId: string | null = null;
    let details: DashboardAgentDetails | null = null;
    if (t) {
      const [dashboard] = await db
        .select({ agentId: agentDashboards.agentId, details: agentDashboards.details })
        .from(agentDashboards)
        .where(eq(agentDashboards.token, t))
        .limit(1);
      if (!dashboard) return NextResponse.json({ ok: false, error: "Not found." }, { status: 404 });
      agentId = dashboard.agentId;
      details = dashboard.details ?? null;
    } else {
      agentId = readAgentSession(req.cookies.get(AGENT_SESSION_COOKIE)?.value);
      if (agentId) {
        const [dashboard] = await db
          .select({ details: agentDashboards.details })
          .from(agentDashboards)
          .where(eq(agentDashboards.agentId, agentId))
          .limit(1);
        details = dashboard?.details ?? null;
      }
    }
    let name = str(body.name);
    let phone = str(body.phone);
    if (agentId && (!name.trim() || !phone.trim())) {
      const [agentRow] = await db
        .select({
          name: agents.name,
          phone: agents.phone,
          brokerage: agents.brokerage,
          headshotUrl: agents.headshotUrl,
          licenseNumber: agents.licenseNumber,
        })
        .from(agents)
        .where(eq(agents.id, agentId))
        .limit(1);
      const agent = effectiveDashboardAgent(details, agentRow ?? null);
      if (!name.trim()) name = agent.name;
      if (!phone.trim()) phone = agent.phone ?? "";
    }
    const result = await submitBookingRequest({
      p: str(body.p) || null,
      a: str(body.a) || null,
      agentId,
      services: arr(body.services),
      address: str(body.address),
      dates: arr(body.dates),
      name,
      phone,
      notes: str(body.notes) || null,
      packageKey: str(body.packageKey) || null,
      addOns: arr(body.addOns, 10),
      flyerQuantity: num(body.flyerQuantity),
      twilightCount: num(body.twilightCount),
      stagingCount: num(body.stagingCount),
      preferredTime: str(body.preferredTime) || null,
      email: str(body.email) || null,
      date: str(body.date) || null,
    });
    return NextResponse.json(result, { status: result.ok ? 200 : 422 });
  } catch (err) {
    console.error("booking request failed", err);
    return NextResponse.json({ ok: false, error: "Something went wrong. Please text us instead." }, { status: 500 });
  }
}
