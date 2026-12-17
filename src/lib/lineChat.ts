/**
 * Line chat (since 2026-12-16): Lukas texts one of the automated lines from
 * his 541 and an OpenCode agent with that line's persona answers
 * (bridge/linechat/, running on thinkcenter). The agent talks to the app only
 * through /api/linechat/v1/*: `inbox` lists his texts to the lines, `send`
 * queues the answer. `send` can only ever text LUKAS_PHONE_541 — the recipient
 * is fixed here, not taken from the request — so the agent can never reach an
 * agent or anyone else.
 */
import { createHash, timingSafeEqual } from "node:crypto";
import { NextResponse } from "next/server";
import { LUKAS_PHONE_541 } from "@/lib/lukasPhones";

export const LINECHAT_RECIPIENT = LUKAS_PHONE_541;
/** Most texts one line may queue to Lukas through `send` per rolling hour. */
export const LINECHAT_HOURLY_CAP = 60;

/** Bearer token whose sha256 hex equals env LINECHAT_TOKEN_HASH, else a 401 response. */
export function requireLineChat(req: Request): Response | null {
  const expected = process.env.LINECHAT_TOKEN_HASH ?? "";
  const header = req.headers.get("authorization") ?? "";
  const token = header.startsWith("Bearer ") ? header.slice(7).trim() : "";
  if (!expected || token.length < 32) return NextResponse.json({ error: "unauthorized" }, { status: 401 });
  const got = Buffer.from(createHash("sha256").update(token).digest("hex"));
  const want = Buffer.from(expected);
  if (got.length !== want.length || !timingSafeEqual(got, want)) {
    return NextResponse.json({ error: "unauthorized" }, { status: 401 });
  }
  return null;
}
