import { NextRequest, NextResponse } from "next/server";
import { submitBookingRequest } from "@/lib/bookingRequests";

/**
 * The booking form's submit (src/app/book, lib/bookingRequests.ts). Public:
 * on r.lukashahn.media directly, and on lukashahn.media through the main
 * site's rewrite. `website` is a honeypot: bots fill it, people never see it.
 */
export async function POST(req: NextRequest) {
  let body: Record<string, unknown>;
  try {
    body = await req.json();
  } catch {
    return NextResponse.json({ ok: false, error: "Bad request." }, { status: 400 });
  }
  if (typeof body.website === "string" && body.website.trim()) return NextResponse.json({ ok: true, firstName: null, items: [] });
  const str = (v: unknown) => (typeof v === "string" ? v : "");
  const arr = (v: unknown) => (Array.isArray(v) ? v.filter((x): x is string => typeof x === "string").slice(0, 31) : []);
  try {
    const result = await submitBookingRequest({
      p: str(body.p) || null,
      a: str(body.a) || null,
      services: arr(body.services),
      address: str(body.address),
      dates: arr(body.dates),
      name: str(body.name),
      phone: str(body.phone),
      notes: str(body.notes) || null,
    });
    return NextResponse.json(result, { status: result.ok ? 200 : 422 });
  } catch (err) {
    console.error("booking request failed", err);
    return NextResponse.json({ ok: false, error: "Something went wrong. Please text us instead." }, { status: 500 });
  }
}
