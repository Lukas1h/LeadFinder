import { NextRequest, NextResponse } from "next/server";
import { getOrCreateAgentDashboard } from "@/lib/agentDashboard";
import { verifyAgentLogin } from "@/lib/agentLogin";
import {
  AGENT_SESSION_COOKIE,
  agentSessionCookie,
  signAgentSession,
} from "@/lib/agentSession";

/**
 * Verifies a texted sign-in code and sets the signed-in agent cookie, sending
 * the browser to the agent's dashboard link.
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

  const phone = typeof body.phone === "string" ? body.phone : "";
  const code = typeof body.code === "string" ? body.code : "";

  try {
    const result = await verifyAgentLogin(phone, code);
    if (!result.ok) return NextResponse.json(result, { status: 401 });

    const { token } = await getOrCreateAgentDashboard(result.agentId);
    const session = signAgentSession(result.agentId);
    if (!session) {
      return NextResponse.json({ ok: false, error: "Sign-in isn't available right now." }, { status: 503 });
    }

    const res = NextResponse.json({ ok: true, url: `/a/${token}` });
    res.cookies.set(AGENT_SESSION_COOKIE, session, agentSessionCookie(session));
    return res;
  } catch (err) {
    console.error("agent login verify failed", err);
    return NextResponse.json({ ok: false, error: "Something went wrong." }, { status: 500 });
  }
}
