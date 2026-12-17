import { createHash, timingSafeEqual } from "node:crypto";
import { markTwilioReceipt } from "@/lib/deliverability/check";

const TWILIO_EMPTY_RESPONSE = '<?xml version="1.0" encoding="UTF-8"?><Response></Response>';

function secretMatches(provided: string, expected: string): boolean {
  if (!expected) return false;
  const a = createHash("sha256").update(provided).digest();
  const b = createHash("sha256").update(expected).digest();
  return timingSafeEqual(a, b);
}

/**
 * Twilio inbound-SMS webhook for the deliverability check. Twilio posts
 * form-encoded From, To and Body; a matching 6-digit token in Body marks that
 * line's Twilio test text received. The query string carries the shared `k`
 * secret, compared in constant time.
 */
export async function POST(request: Request) {
  const url = new URL(request.url);
  const provided = url.searchParams.get("k") ?? "";
  const expected = process.env.TWILIO_HOOK_SECRET ?? "";
  if (!secretMatches(provided, expected)) {
    return new Response("forbidden", { status: 403 });
  }

  const raw = await request.text();
  const params = new URLSearchParams(raw);
  const from = params.get("From") ?? "";
  const body = params.get("Body") ?? "";
  await markTwilioReceipt(from, body, new Date());

  return new Response(TWILIO_EMPTY_RESPONSE, {
    status: 200,
    headers: { "content-type": "text/xml" },
  });
}
