import { NextRequest, NextResponse } from "next/server";
import {
  AGENT_LOGIN_NOT_CONFIGURED_ERROR,
  AGENT_LOGIN_RATE_LIMIT_ERROR,
  startAgentLogin,
} from "@/lib/agentLogin";

/**
 * Requests a texted sign-in code for the agent dashboard. `website` is a
 * honeypot (same as /api/book): bots fill it, people never see it.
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
  if (typeof body.website === "string" && body.website.trim()) return NextResponse.json({ ok: true });

  const phone = typeof body.phone === "string" ? body.phone : "";
  const h = req.headers;
  const ip = h.get("x-forwarded-for")?.split(",")[0]?.trim() || h.get("x-real-ip")?.trim() || null;

  try {
    const result = await startAgentLogin(phone, ip);
    if (result.ok) return NextResponse.json(result, { status: 200 });
    const status =
      result.error === AGENT_LOGIN_RATE_LIMIT_ERROR
        ? 429
        : result.error === AGENT_LOGIN_NOT_CONFIGURED_ERROR
          ? 503
          : 422;
    return NextResponse.json(result, { status });
  } catch (err) {
    console.error("agent login start failed", err);
    return NextResponse.json({ ok: false, error: "Something went wrong." }, { status: 500 });
  }
}
