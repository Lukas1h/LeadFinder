import { NextResponse } from "next/server";
import { startDeliverabilityRun } from "@/lib/deliverability/check";

/** Manual deliverability run (CRON_SECRET bearer, same as the cron routes). */
export async function POST(request: Request) {
  if (request.headers.get("authorization") !== `Bearer ${process.env.CRON_SECRET}`) {
    return NextResponse.json({ error: "unauthorized" }, { status: 401 });
  }

  try {
    const result = await startDeliverabilityRun("manual");
    return NextResponse.json(result);
  } catch (err) {
    console.error("manual deliverability run failed", err);
    return NextResponse.json({ error: "deliverability run failed" }, { status: 500 });
  }
}
