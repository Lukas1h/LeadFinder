// Is an agent's number a cell phone? Twilio Lookup v2's line type
// intelligence ($0.008 a lookup) says mobile / landline / fixedVoip /
// nonFixedVoip / tollFree / … . A number that isn't mobile is usually an
// office line or a brokerage switchboard ("Thank you for messaging eXp
// Realty…"), so that agent needs a real cell number before a cold text
// (2026-11-30). Only stored, never shown in the UI; query it:
//
//   select name, phone, phone_line_type from agents
//   where phone_line_type not in ('mobile', 'unknown');
//
// Checked for agents about to be cold-texted (dueForLineCheck) by
// /api/cron/phone-lines; scripts/check-phone-lines.mts backfills older ones.
// Each lookup is stamped with the number it checked, so editing an agent's
// phone gets the new one checked on the next run.

import { and, desc, eq, isNotNull, isNull, sql } from "drizzle-orm";
import { db } from "@/db";
import { agents, listings } from "@/db/schema";

/** How recent an agent's newest listing must be for the cron to check them: they're on the Leads board. */
export const LINE_CHECK_LISTING_DAYS = 30;

export function lineLookupConfigured(): boolean {
  return !!(process.env.TWILIO_API_KEY_SID && process.env.TWILIO_API_KEY_SECRET);
}

export interface LineInfo {
  /** Twilio's type, or "invalid" for a number Twilio says isn't a real one, or "unknown". */
  type: string;
  carrier: string | null;
}

/** Twilio refused the request (bad credentials, out of funds, rate limit, outage): stop the run. */
export class LineLookupError extends Error {}

/** US 10-digit number → +1XXXXXXXXXX, or null when it isn't one. */
export function toE164(phone: string): string | null {
  const d = phone.replace(/\D/g, "").replace(/^1(\d{10})$/, "$1");
  return d.length === 10 ? `+1${d}` : null;
}

export async function lookupLineType(phone: string): Promise<LineInfo> {
  const e164 = toE164(phone);
  if (!e164) return { type: "invalid", carrier: null };
  const auth = Buffer.from(`${process.env.TWILIO_API_KEY_SID}:${process.env.TWILIO_API_KEY_SECRET}`).toString("base64");
  const res = await fetch(
    `https://lookups.twilio.com/v2/PhoneNumbers/${encodeURIComponent(e164)}?Fields=line_type_intelligence`,
    { headers: { Authorization: `Basic ${auth}` }, signal: AbortSignal.timeout(15_000) }
  );
  if (res.status === 404) return { type: "invalid", carrier: null };
  if (!res.ok) throw new LineLookupError(`Twilio ${res.status}: ${(await res.text()).slice(0, 200)}`);
  const body = (await res.json()) as {
    valid?: boolean;
    line_type_intelligence?: { type?: string | null; carrier_name?: string | null; error_code?: number | null } | null;
  };
  if (body.valid === false) return { type: "invalid", carrier: null };
  const lti = body.line_type_intelligence;
  // A 200 can still carry a failed lookup, e.g. 60627 "trial account lookup
  // quota exceeded". Don't store that as "unknown": stop, and retry later.
  if (lti?.error_code && !lti.type) throw new LineLookupError(`Twilio line type error ${lti.error_code}`);
  return { type: lti?.type || "unknown", carrier: lti?.carrier_name || null };
}

export interface DueAgent {
  id: string;
  name: string | null;
  phone: string;
}

/**
 * Agents whose number hasn't been checked (or changed since): cold, never
 * contacted, with a phone. By default only those with a listing found in the
 * last LINE_CHECK_LISTING_DAYS (the ones he's about to text), newest first;
 * `anyListing` drops that for a backfill.
 */
export async function dueForLineCheck(limit: number, opts: { anyListing?: boolean } = {}): Promise<DueAgent[]> {
  const newest = sql<Date>`(select max(${listings.foundAt}) from ${listings} where ${listings.agentId} = ${agents.id})`;
  const rows = await db
    .select({ id: agents.id, name: agents.name, phone: agents.phone })
    .from(agents)
    .where(
      and(
        isNotNull(agents.phone),
        sql`${agents.phoneLineCheckedNumber} is distinct from ${agents.phone}`,
        eq(agents.relationshipStatus, "cold"),
        isNull(agents.lastContactedAt),
        opts.anyListing
          ? undefined
          : sql`${newest} > now() - make_interval(days => ${LINE_CHECK_LISTING_DAYS})`
      )
    )
    .orderBy(desc(sql`${newest}`))
    .limit(limit);
  return rows as DueAgent[];
}

export interface LineCheckSummary {
  checked: number;
  notMobile: number;
  stoppedEarly: string | null;
}

/** Looks up each agent and saves the result. Stops at the first Twilio refusal. */
export async function checkLines(due: DueAgent[], log: (line: string) => void = () => {}): Promise<LineCheckSummary> {
  const summary: LineCheckSummary = { checked: 0, notMobile: 0, stoppedEarly: null };
  for (const a of due) {
    let info: LineInfo;
    try {
      info = await lookupLineType(a.phone);
    } catch (e) {
      summary.stoppedEarly = e instanceof Error ? e.message : String(e);
      break;
    }
    await db
      .update(agents)
      .set({
        phoneLineType: info.type,
        phoneCarrier: info.carrier,
        phoneLineCheckedAt: new Date(),
        phoneLineCheckedNumber: a.phone,
      })
      .where(eq(agents.id, a.id));
    summary.checked++;
    if (info.type !== "mobile") summary.notMobile++;
    log(`${a.name ?? "?"} ${a.phone}: ${info.type}${info.carrier ? ` (${info.carrier})` : ""}`);
  }
  return summary;
}
