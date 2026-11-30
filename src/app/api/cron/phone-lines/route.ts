import { NextRequest, NextResponse } from "next/server";
import { checkLines, dueForLineCheck, lineLookupConfigured } from "@/lib/phoneLineType";

export const maxDuration = 120;
/** At $0.008 a lookup, a full run is 40¢; new agents arrive a few hundred a week. */
const PER_RUN = 50;

/** Every 15 minutes: line type (mobile or not) for new agents about to be cold-texted (lib/phoneLineType.ts). */
export async function GET(request: NextRequest) {
  const authHeader = request.headers.get("authorization");
  if (authHeader !== `Bearer ${process.env.CRON_SECRET}`) {
    return NextResponse.json({ error: "unauthorized" }, { status: 401 });
  }
  if (!lineLookupConfigured()) {
    return NextResponse.json({ skipped: "TWILIO_API_KEY_SID / TWILIO_API_KEY_SECRET not set" });
  }
  const due = await dueForLineCheck(PER_RUN);
  const summary = await checkLines(due);
  return NextResponse.json({ due: due.length, ...summary });
}
