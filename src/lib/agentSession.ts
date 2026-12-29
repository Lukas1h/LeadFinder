import { createHmac, timingSafeEqual } from "node:crypto";
import { cookies } from "next/headers";

/**
 * The agent dashboard's signed-in cookie (src/lib/agentSession.ts). Separate
 * from the admin gate in lib/adminSession.ts: an agent signs in by texting a
 * code to their number (lib/agentLogin.ts) and gets an HMAC-signed cookie
 * naming their agent id, good for 90 days. Without a secret sessions are
 * disabled rather than unsigned.
 */

export const AGENT_SESSION_COOKIE = "hm_agent";
export const AGENT_SESSION_MAX_AGE = 60 * 60 * 24 * 90;

const KEY_LABEL = "hm-agent-session-v1";

function sessionKey(): Buffer | null {
  const secret = process.env.AGENT_SESSION_SECRET || process.env.SESSION_SECRET;
  if (!secret) return null;
  return createHmac("sha256", secret).update(KEY_LABEL).digest();
}

export function agentSessionsEnabled(): boolean {
  return sessionKey() !== null;
}

function signPayload(payload: string, key: Buffer): string {
  return createHmac("sha256", key).update(payload).digest("base64url");
}

export function signAgentSession(agentId: string, now = Date.now()): string | null {
  const key = sessionKey();
  if (!key) return null;
  const payload = Buffer.from(
    JSON.stringify({ a: agentId, e: now + AGENT_SESSION_MAX_AGE * 1000 }),
  ).toString("base64url");
  return `${payload}.${signPayload(payload, key)}`;
}

export function readAgentSession(value: string | undefined | null, now = Date.now()): string | null {
  try {
    const key = sessionKey();
    if (!key || !value) return null;
    const parts = value.split(".");
    if (parts.length !== 2) return null;
    const [payload, signature] = parts;
    if (!payload || !signature) return null;

    const expected = Buffer.from(signPayload(payload, key));
    const actual = Buffer.from(signature);
    if (expected.length !== actual.length) return null;
    if (!timingSafeEqual(expected, actual)) return null;

    const decoded = JSON.parse(Buffer.from(payload, "base64url").toString("utf8")) as {
      a?: unknown;
      e?: unknown;
    };
    if (typeof decoded.a !== "string" || !decoded.a) return null;
    if (typeof decoded.e !== "number" || !Number.isFinite(decoded.e) || decoded.e <= now) return null;
    return decoded.a;
  } catch {
    return null;
  }
}

export interface AgentSessionCookieOptions {
  httpOnly: boolean;
  secure: boolean;
  sameSite: "lax";
  path: string;
  maxAge: number;
}

export function agentSessionCookie(value: string): AgentSessionCookieOptions {
  // Called with the cookie value at the set(...) site; the options themselves
  // don't depend on it.
  void value;
  return {
    httpOnly: true,
    secure: process.env.NODE_ENV === "production",
    sameSite: "lax",
    path: "/",
    maxAge: AGENT_SESSION_MAX_AGE,
  };
}

export function clearedAgentSessionCookie(): AgentSessionCookieOptions {
  return { ...agentSessionCookie(""), maxAge: 0 };
}

export async function currentAgentId(): Promise<string | null> {
  const store = await cookies();
  return readAgentSession(store.get(AGENT_SESSION_COOKIE)?.value);
}
