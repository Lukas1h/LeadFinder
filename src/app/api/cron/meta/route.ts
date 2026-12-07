import { NextRequest, NextResponse } from "next/server";
import { syncMetaLeads } from "@/lib/meta";

export const maxDuration = 120;

/** Every 15 minutes: retry Meta leads whose answers didn't load, and report bookings by Meta leads back to Meta (lib/meta.ts). */
export async function GET(request: NextRequest) {
  if (request.headers.get("authorization") !== `Bearer ${process.env.CRON_SECRET}`) {
    return NextResponse.json({ error: "unauthorized" }, { status: 401 });
  }
  if (!process.env.META_ACCESS_TOKEN) {
    return NextResponse.json({ skipped: "META_ACCESS_TOKEN not set" });
  }
  return NextResponse.json(await syncMetaLeads());
}
