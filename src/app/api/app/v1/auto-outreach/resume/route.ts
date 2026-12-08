import { NextResponse } from "next/server";
import { requireAppAuth } from "@/lib/appApiAuth";
import { clearPause } from "@/lib/autoOutreach/status";

/** POST { lineId } — "Resume" on the paused banner (clears paused_reason). */
export async function POST(req: Request) {
  const denied = requireAppAuth(req);
  if (denied) return denied;
  const body = (await req.json().catch(() => null)) as { lineId?: unknown } | null;
  if (typeof body?.lineId !== "string") return NextResponse.json({ error: "lineId required" }, { status: 400 });
  await clearPause(body.lineId);
  return NextResponse.json({ ok: true });
}
