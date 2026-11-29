import { NextRequest, NextResponse } from "next/server";
import { runPendingMediaImports } from "@/lib/mediaImport";

// Vercel's Fluid ceiling; a run copies as many files as fit and leaves the
// rest queued for the next minute's run.
export const maxDuration = 300;
const SAFETY_MS = 30_000;

/**
 * Continues shooter link imports (src/lib/mediaImport.ts) that the upload
 * request's after() didn't finish: big folders, or a run that died mid-copy.
 * Runs every minute (vercel.json). Claims each import with a status/time
 * guard, so it never races the after() run.
 */
export async function GET(request: NextRequest) {
  const authHeader = request.headers.get("authorization");
  if (authHeader !== `Bearer ${process.env.CRON_SECRET}`) {
    return NextResponse.json({ error: "unauthorized" }, { status: 401 });
  }

  const deadline = Date.now() + maxDuration * 1000 - SAFETY_MS;
  const summary = await runPendingMediaImports(deadline);
  return NextResponse.json(summary);
}
