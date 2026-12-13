import { NextResponse } from "next/server";
import { eq } from "drizzle-orm";
import { db } from "@/db";
import { phoneHosts, type PhoneHost } from "@/db/schema";
import { hashBridgeToken } from "@/lib/autoOutreach/bridgeAuth";

/**
 * Auth for the phone hubs (/api/hub/v1/*, bridge/hub/). Each Mac running the
 * hub has its own token, so the token alone says which hub is calling. Same
 * shape as the line bridges' requireBridgeLine: sha256 of the bearer token is
 * the phone_hosts.token_hash. Handlers start with:
 *   const auth = await requireHubHost(req); if (auth instanceof Response) return auth;
 *   const host = auth;
 */
export async function requireHubHost(req: Request): Promise<PhoneHost | Response> {
  const header = req.headers.get("authorization") ?? "";
  const token = header.startsWith("Bearer ") ? header.slice(7).trim() : "";
  if (token.length < 32) return NextResponse.json({ error: "unauthorized" }, { status: 401 });
  const [host] = await db.select().from(phoneHosts).where(eq(phoneHosts.tokenHash, hashBridgeToken(token)));
  if (!host) return NextResponse.json({ error: "unauthorized" }, { status: 401 });
  return host;
}
