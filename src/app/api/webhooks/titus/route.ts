import { revalidatePath } from "next/cache";
import { drizzleTitusStore } from "@/lib/titus/store";
import { applyTitusEvent, parseTitusEvent, verifyTitusSignature } from "@/lib/titus/webhook";

/**
 * Titus webhook (subscribe to checkout.updated + loan application events):
 * verifies the HMAC on the raw body, applies the event idempotently, and
 * answers 200 so Titus stops retrying. Anything thrown is a 500 so it retries.
 */
export async function POST(req: Request) {
  const secret = process.env.TITUS_WEBHOOK_SECRET?.trim();
  if (!secret) return Response.json({ error: "not configured" }, { status: 503 });

  const rawBody = await req.text();
  const verified = verifyTitusSignature({
    secret,
    rawBody,
    signature: req.headers.get("x-webhook-signature"),
    timestamp: req.headers.get("x-webhook-timestamp"),
  });
  if (!verified.ok) {
    console.error("titus webhook: rejected signature", verified.reason);
    return Response.json({ error: "invalid signature" }, { status: 401 });
  }

  const event = parseTitusEvent(rawBody);
  if (!event) return Response.json({ error: "invalid event" }, { status: 400 });

  try {
    const result = await applyTitusEvent(event, drizzleTitusStore());
    if (result.bookingId) revalidatePath("/booked");
    return Response.json({ ok: true, action: result.action });
  } catch (err) {
    console.error("titus webhook: failed to apply event", err instanceof Error ? err.message : err);
    return Response.json({ error: "event processing failed" }, { status: 500 });
  }
}
