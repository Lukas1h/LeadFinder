import { NextResponse } from "next/server";
import { requireAppAuth } from "@/lib/appApiAuth";
import { resumeHeldLine } from "@/lib/autoOutreach/healthDb";

/** POST { lineId } — "Keep sending" on the held-for-today banner. */
export async function POST(req: Request) {
  const denied = requireAppAuth(req);
  if (denied) return denied;
  const body = (await req.json().catch(() => null)) as { lineId?: unknown } | null;
  if (typeof body?.lineId !== "string") return NextResponse.json({ error: "lineId required" }, { status: 400 });
  await resumeHeldLine(body.lineId);
  return NextResponse.json({ ok: true });
}
