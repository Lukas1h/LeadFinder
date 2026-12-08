import { NextResponse } from "next/server";
import { requireAppAuth } from "@/lib/appApiAuth";
import { setAutoSend } from "@/lib/autoOutreach/status";

/** POST { lineId, on } — the automatic-texting switch. Only ever Lukas's tap. */
export async function POST(req: Request) {
  const denied = requireAppAuth(req);
  if (denied) return denied;
  const body = (await req.json().catch(() => null)) as { lineId?: unknown; on?: unknown } | null;
  if (typeof body?.lineId !== "string" || typeof body.on !== "boolean") {
    return NextResponse.json({ error: "lineId and on required" }, { status: 400 });
  }
  await setAutoSend(body.lineId, body.on);
  return NextResponse.json({ ok: true });
}
