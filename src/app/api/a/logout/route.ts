import { NextResponse } from "next/server";
import { AGENT_SESSION_COOKIE, clearedAgentSessionCookie } from "@/lib/agentSession";

/** Signs the agent dashboard out by clearing the signed-in cookie. */
export async function POST() {
  const res = NextResponse.json({ ok: true });
  res.cookies.set(AGENT_SESSION_COOKIE, "", clearedAgentSessionCookie());
  return res;
}
