/**
 * Lukas's three numbers, and which one an agent page (and its "Save my
 * contact" card) shows. Client-safe: no db imports, so the builder can show
 * what "Auto" will pick.
 *
 * The number now lives on the market row (`markets.phone`, `website_phone`)
 * and is read through the per-request `MarketIndex` (lib/marketsData.ts). The
 * constants below are the pre-2026-12-08 fallback, used only while a column
 * is still null (and by client components, which never build an index).
 *
 * Old rule (Lukas, 2026-11-27): the agent's own area code decides.
 * - 541 (and its 458 overlay) → his 541 number
 * - 503 / 971 (Portland) → the Portland line, (971) 871-2900 since 2026-12-16
 * - any California area code → (916) 820-4640 (until there are more CA numbers)
 * An agent with no phone, or another area code, falls back to the page's
 * market: Portland → 971, a California market → 916, else 541.
 *
 * The website (lukashahn.media, its area pages, /book and their contact
 * cards): a California market → 916, anything else → 541.
 *
 * The old Portland number (971) 480-3552 was carrier-blocked for sending on
 * 2026-12-15 and is retired (incoming only, on Lukas's iPhone 16e); a page
 * that still picks it shows the new (971) 871-2900 instead, and it stays in
 * LUKAS_OWN_NUMBERS so texts from it are never matched to an agent. The
 * website still shows 541.
 */

import type { MarketDef, MarketIndex } from "@/lib/markets";

export interface LukasPhone {
  e164: string;
  label: string;
}

export const LUKAS_PHONE_541 = "+15414303372";
export const LUKAS_PHONE_971 = "+19718712900";
/** Retired 2026-12-16 (carrier-blocked for sending); incoming only. */
export const LUKAS_PHONE_971_OLD = "+19714803552";
export const LUKAS_PHONE_951 = "+19519059425";
export const LUKAS_PHONE_916 = "+19168204640";

export const LUKAS_PHONES: LukasPhone[] = [
  { e164: LUKAS_PHONE_541, label: "(541) 430-3372 · Eugene / rest of Oregon" },
  { e164: LUKAS_PHONE_971, label: "(971) 871-2900 · Portland" },
  { e164: LUKAS_PHONE_951, label: "(951) 905-9425 · Southern California" },
  { e164: LUKAS_PHONE_916, label: "(916) 820-4640 · California" },
];

const DELIVERABILITY_TWILIO_NUMBER = process.env.DELIVERABILITY_TWILIO_NUMBER?.trim();

/** Every number that is Lukas's, retired ones included: never an agent's. */
export const LUKAS_OWN_NUMBERS: string[] = [
  ...LUKAS_PHONES.map((p) => p.e164),
  LUKAS_PHONE_971_OLD,
  "+19094965572",
  ...(DELIVERABILITY_TWILIO_NUMBER ? [DELIVERABILITY_TWILIO_NUMBER] : []),
];

const PORTLAND_CODES = new Set(["503", "971"]);

/** Every California area code (incl. overlays) as of 2026. */
const CALIFORNIA_CODES = new Set([
  "209", "213", "279", "310", "323", "341", "350", "369", "408", "415", "424", "442", "510", "530",
  "559", "562", "619", "626", "628", "650", "657", "661", "669", "707", "714", "738", "747", "760",
  "805", "818", "820", "831", "837", "840", "858", "909", "916", "925", "949", "951",
]);

/** The 3-digit area code of a US phone in any format ("541-555-1234", "+15415551234"), or null. */
export function areaCodeOf(phone: string | null | undefined): string | null {
  const d = (phone ?? "").replace(/\D/g, "");
  const ten = d.length === 11 && d.startsWith("1") ? d.slice(1) : d;
  return ten.length === 10 ? ten.slice(0, 3) : null;
}

/** Lukas's number for an agent's phone: its area code → that market's phone, else the old code rules. */
export function lukasPhoneForAgentPhone(
  phone: string | null | undefined,
  markets?: MarketIndex | null
): string | null {
  const code = areaCodeOf(phone);
  if (!code) return null;
  // The market whose area_codes hold this one, when it has a number on file.
  const m = markets?.all.find((x) => x.areaCodes.includes(code) && x.phone);
  if (m?.phone) return m.phone;
  if (code === "541" || code === "458") return LUKAS_PHONE_541;
  if (PORTLAND_CODES.has(code)) return LUKAS_PHONE_971;
  if (CALIFORNIA_CODES.has(code)) return LUKAS_PHONE_916;
  return null;
}

/** True when `e164` is one of Lukas's numbers (what content.myPhone may hold). */
export function isLukasPhone(e164: string | null | undefined): e164 is string {
  return LUKAS_PHONES.some((p) => p.e164 === e164);
}

/**
 * The number an agent page shows: the page's own pick (content.myPhone),
 * else the agent's area code, else the page's market (key + state), else 541.
 * Pass `markets` (the request's MarketIndex) to read the market row; without
 * one, the old constants still answer.
 */
export function resolveLukasPhone(input: {
  myPhone?: string | null;
  agentPhone?: string | null;
  marketKey?: string | null;
  marketState?: string | null;
  /** An area page / the website rather than an agent's own link. */
  website?: boolean;
  /** The market row itself, when the caller already has it. */
  market?: MarketDef | null;
  /** The request's markets, for the area-code and market-key lookups. */
  markets?: MarketIndex | null;
}): string {
  const m = input.market ?? input.markets?.get(input.marketKey) ?? null;
  const own = [m?.phone, m?.websitePhone].filter((p): p is string => !!p);
  if (input.myPhone === LUKAS_PHONE_971_OLD) return LUKAS_PHONE_971;
  if (input.myPhone && (isLukasPhone(input.myPhone) || own.includes(input.myPhone))) return input.myPhone;
  if (input.website) {
    return m?.websitePhone ?? m?.phone ?? ((input.marketState ?? "").toUpperCase() === "CA" ? LUKAS_PHONE_916 : LUKAS_PHONE_541);
  }
  const byAgent = lukasPhoneForAgentPhone(input.agentPhone, input.markets);
  if (byAgent) return byAgent;
  if (m?.phone) return m.phone;
  if ((input.marketState ?? "").toUpperCase() === "CA") return LUKAS_PHONE_916;
  return LUKAS_PHONE_541;
}
