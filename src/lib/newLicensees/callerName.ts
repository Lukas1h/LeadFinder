// Twilio Lookup v2 with caller name, for a skip-traced cell number.
//
// The line-type half is the same lookup as lib/phoneLineType.ts; this adds
// `Fields=caller_name` so a number that belongs to someone else (a spouse's
// family plan is fine — their surname still matches; a business or a
// stranger's number isn't) can be dropped before it becomes an agent.
//
// Same credentials as phoneLineType.ts (TWILIO_API_KEY_SID/SECRET). One
// Lookup call carries both fields, so it costs one lookup.

import { LineLookupError, toE164 } from "@/lib/phoneLineType";

export interface CallerInfo {
  /** Twilio's line type ("mobile", "landline", "fixedVoip", …), "invalid" or "unknown". */
  type: string;
  carrier: string | null;
  /** CNAM-style caller name when Twilio knows it ("JOHN SMITH", "SMITH, JOHN"), else null. */
  callerName: string | null;
}

export function callerLookupConfigured(): boolean {
  return !!(process.env.TWILIO_API_KEY_SID && process.env.TWILIO_API_KEY_SECRET);
}

export async function lookupCallerInfo(phone: string): Promise<CallerInfo> {
  const e164 = toE164(phone);
  if (!e164) return { type: "invalid", carrier: null, callerName: null };
  const auth = Buffer.from(`${process.env.TWILIO_API_KEY_SID}:${process.env.TWILIO_API_KEY_SECRET}`).toString("base64");
  const res = await fetch(
    `https://lookups.twilio.com/v2/PhoneNumbers/${encodeURIComponent(e164)}?Fields=line_type_intelligence,caller_name`,
    { headers: { Authorization: `Basic ${auth}` }, signal: AbortSignal.timeout(15_000) }
  );
  if (res.status === 404) return { type: "invalid", carrier: null, callerName: null };
  if (!res.ok) throw new LineLookupError(`Twilio ${res.status}: ${(await res.text()).slice(0, 200)}`);

  const body = (await res.json()) as {
    valid?: boolean;
    line_type_intelligence?: { type?: string | null; carrier_name?: string | null; error_code?: number | null } | null;
    caller_name?: { caller_name?: string | null; error_code?: number | null } | string | null;
  };
  if (body.valid === false) return { type: "invalid", carrier: null, callerName: null };

  const lti = body.line_type_intelligence;
  // A 200 can still carry a failed lookup (e.g. 60627 trial quota exceeded);
  // don't store that as "unknown".
  if (lti?.error_code && !lti.type) throw new LineLookupError(`Twilio line type error ${lti.error_code}`);

  const rawName =
    typeof body.caller_name === "string" ? body.caller_name : (body.caller_name?.caller_name ?? null);
  return {
    type: lti?.type || "unknown",
    carrier: lti?.carrier_name || null,
    callerName: (rawName ?? "").trim() || null,
  };
}
