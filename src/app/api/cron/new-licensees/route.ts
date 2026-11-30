import { NextRequest, NextResponse } from "next/server";
import { callerLookupConfigured } from "@/lib/newLicensees/callerName";
import { importNewLicensees } from "@/lib/newLicensees/import";
import { tracerfyConfigured } from "@/lib/newLicensees/tracerfy";

/** Roster downloads + one Tracerfy batch (polled every 20 s) + 150 Twilio lookups. */
export const maxDuration = 300;
/** The DRE/OREA rosters cover ~31 days; two weeks catches everything between weekly runs. */
const SINCE_DAYS = 14;
const MAX_TRACES = 150;

/** Weekly: import newly licensed CA/OR agents as cold agents (src/lib/newLicensees/import.ts). */
export async function GET(request: NextRequest) {
  const authHeader = request.headers.get("authorization");
  if (authHeader !== `Bearer ${process.env.CRON_SECRET}`) {
    return NextResponse.json({ error: "unauthorized" }, { status: 401 });
  }
  if (!tracerfyConfigured() || !callerLookupConfigured()) {
    return NextResponse.json({ skipped: "TRACERFY_API_KEY / TWILIO_API_KEY_SID+SECRET not set" });
  }
  const since = new Date(Date.now() - SINCE_DAYS * 24 * 60 * 60 * 1000);
  const summary = await importNewLicensees({
    since,
    states: ["CA", "OR"],
    mode: "write",
    maxTraces: MAX_TRACES,
    log: (line) => console.log(line),
  });
  return NextResponse.json(summary);
}
