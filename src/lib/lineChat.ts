/**
 * Line chat (since 2026-12-16; reworked 2026-12-17). The warm-up contacts
 * (Lukas's 541 and two friends who agreed) text the automated lines and an
 * LLM answers in one casual, slightly sarcastic texting style
 * (bridge/linechat/, on imac-server). Only the 916 ↔ Lukas's 541 conversation
 * gets tools (shell, web, read-only DB). The daemon talks to the app only
 * through /api/linechat/v1/*: `inbox` lists texts from these contacts to the
 * lines, `send` queues the answer — and `send` refuses any recipient not in
 * LINECHAT_CONTACTS, so it can never reach an agent.
 */
import { createHash, timingSafeEqual } from "node:crypto";
import { NextResponse } from "next/server";
import { LUKAS_PHONE_541 } from "@/lib/lukasPhones";

/** Who the lines may chat with: Lukas's 541 and the two warm-up friends. */
export const LINECHAT_CONTACTS: readonly string[] = [LUKAS_PHONE_541, "+15413750022", "+15417337873"];
/** Most texts one line may queue to one contact through `send` per rolling hour. */
export const LINECHAT_HOURLY_CAP = 250;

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
