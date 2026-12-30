import { NextRequest, NextResponse } from "next/server";
import { startTitusCheckout } from "@/lib/titus/service";

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const NO_STORE = { "Cache-Control": "no-store" };

/** Starts (or reuses) the booking's Titus hosted checkout for the agent dashboard's "Pay at close" button. */
export async function POST(req: NextRequest, { params }: { params: Promise<{ token: string }> }) {
  const { token } = await params;
  if (!token) return NextResponse.json({ error: "Not found" }, { status: 404, headers: NO_STORE });

  let body: unknown;
  try {
    body = await req.json();
  } catch {
    return NextResponse.json({ error: "Invalid JSON body" }, { status: 400, headers: NO_STORE });
  }
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    return NextResponse.json({ error: "Invalid request body" }, { status: 400, headers: NO_STORE });
  }
  const { bookingId } = body as { bookingId?: unknown };
  if (typeof bookingId !== "string" || !UUID_RE.test(bookingId)) {
    return NextResponse.json({ error: "bookingId is required" }, { status: 400, headers: NO_STORE });
  }

  const result = await startTitusCheckout(token, bookingId);
  if ("error" in result) {
    return NextResponse.json({ error: result.error }, { status: result.status, headers: NO_STORE });
  }
  return NextResponse.json({ url: result.url }, { headers: NO_STORE });
}
