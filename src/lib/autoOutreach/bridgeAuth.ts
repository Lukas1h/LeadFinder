import { createHash } from "node:crypto";
import { NextResponse } from "next/server";
import { eq } from "drizzle-orm";
import { db } from "@/db";
import { imessageLines, type ImessageLine } from "@/db/schema";

/** sha256 hex of a bridge token — what imessage_lines.token_hash stores. */
export function hashBridgeToken(token: string): string {
  return createHash("sha256").update(token).digest("hex");
}

/**
 * Auth for the Mac bridges (/api/bridge/v1/*). Each line has its own token, so
 * the token alone says which number is calling. Handlers start with:
 *   const auth = await requireBridgeLine(req); if (auth instanceof Response) return auth;
 *   const line = auth;
 */
export async function requireBridgeLine(req: Request): Promise<ImessageLine | Response> {
  const header = req.headers.get("authorization") ?? "";
  const token = header.startsWith("Bearer ") ? header.slice(7).trim() : "";
  if (token.length < 32) return NextResponse.json({ error: "unauthorized" }, { status: 401 });
  const [line] = await db
    .select()
    .from(imessageLines)
    .where(eq(imessageLines.tokenHash, hashBridgeToken(token)));
  if (!line) return NextResponse.json({ error: "unauthorized" }, { status: 401 });
  return line;
}
