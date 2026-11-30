// The new-licensee import pipeline: CA DRE + OR OREA rosters → live markets →
// no already-known licenses → Tracerfy skip trace → mobile line + caller-name
// check → cold agents (agents.newAgentAddedAt set).
//
// Run by scripts/import-new-licensees.mts (list by default; --trace spends
// credits without writing; --write inserts) and weekly by
// /api/cron/new-licensees. A "list" run is completely free: it stops before
// the cap and never calls Tracerfy or Twilio.

import { isNotNull } from "drizzle-orm";
import { db } from "@/db";
import { agents } from "@/db/schema";
import { formatDateOnly } from "@/lib/format";
import { UNASSIGNED, type Market } from "@/lib/markets";
import { getMarkets } from "@/lib/marketsData";
import { normalizePhone } from "@/lib/normalize";
import { callerLookupConfigured, lookupCallerInfo } from "./callerName";
import { fetchCaLicensees, type LicenseCandidate } from "./dre";
import { fetchOrLicensees } from "./orea";
import { tracePeople, tracerfyConfigured } from "./tracerfy";

export type StateCode = "CA" | "OR";
export type ImportMode = "list" | "trace" | "write";

export interface ImportOptions {
  /** First-license date to include (its local calendar day, e.g. 14 days ago). */
  since: Date;
  states: StateCode[];
  mode: ImportMode;
  /** Most people to skip trace in one run (one Tracerfy batch). */
  maxTraces: number;
  log?: (line: string) => void;
}

/** How many people reached (or left) each step of the run. */
export interface StepCounts {
  /** State roster rows in the date window. */
  fetched: number;
  /** Dropped: out of state / not in a live market ("unassigned" or a paused/killed market). */
  outOfArea: number;
  /** Dropped: this license number is already on an agent. */
  alreadyKnown: number;
  /** Left after the two filters above — what "list" shows. */
  candidates: number;
  /** Dropped by maxTraces (they stay for the next run). */
  overCap: number;
  /** Sent to Tracerfy. */
  traced: number;
  /** Tracerfy returned a phone. */
  hits: number;
  /** Dropped: Twilio says the number isn't a mobile line. */
  notMobile: number;
  /** Dropped: the caller ID shares neither the first nor the last name. */
  callerMismatch: number;
  /** Dropped: this phone is already on an agent (or on an earlier person in this run). */
  phoneAlreadyUsed: number;
  /** Agents rows actually written (mode "write"). */
  inserted: number;
}

export interface PersonRow {
  state: StateCode;
  name: string;
  firstName: string;
  lastName: string;
  city: string;
  /** The address's state (may differ from the issuing state). */
  stateCode: string;
  market: Market;
  licenseNumber: string;
  licensedOn: string;
  phone: string | null;
  phoneType: string | null;
  carrier: string | null;
  callerName: string | null;
  status: "candidate" | "inserted" | "dropped";
  dropReason: string | null;
}

export interface Summary {
  since: string;
  states: StateCode[];
  mode: ImportMode;
  totals: StepCounts;
  byState: Partial<Record<StateCode, StepCounts>>;
  byMarket: Record<Market, StepCounts>;
  creditsCharged: number;
  queueId: string | null;
  /** "list": every candidate; "trace"/"write": everyone in the capped batch with their outcome. */
  people: PersonRow[];
}

function emptyCounts(): StepCounts {
  return {
    fetched: 0,
    outOfArea: 0,
    alreadyKnown: 0,
    candidates: 0,
    overCap: 0,
    traced: 0,
    hits: 0,
    notMobile: 0,
    callerMismatch: 0,
    phoneAlreadyUsed: 0,
    inserted: 0,
  };
}

/** Local calendar day as "YYYY-MM-DD" (license dates are date-only). */
function isoDay(date: Date): string {
  const y = date.getFullYear();
  const m = String(date.getMonth() + 1).padStart(2, "0");
  const d = String(date.getDate()).padStart(2, "0");
  return `${y}-${m}-${d}`;
}

function tenDigits(phone: string | null | undefined): string | null {
  const digits = (phone ?? "")
    .replace(/\D/g, "")
    .replace(/^1(\d{10})$/, "$1");
  return digits.length === 10 ? digits : null;
}

/** Lowercase letter tokens; apostrophes are dropped so O'Brien matches OBRIEN. */
function nameTokens(value: string): string[] {
  return value
    .replace(/[’']/g, "")
    .toLowerCase()
    .split(/[^a-z]+/)
    .filter(Boolean);
}

/**
 * A blank caller ID passes; a caller ID that shares the agent's first name or
 * last name passes (a spouse's family-plan line shares the surname). Only a
 * caller ID with neither is someone else's / a business number.
 */
export function callerSharesName(callerName: string | null, firstName: string, lastName: string): boolean {
  if (!callerName) return true;
  const tokens = new Set(nameTokens(callerName));
  const first = nameTokens(firstName).slice(0, 1);
  const last = nameTokens(lastName);
  return first.some((t) => tokens.has(t)) || last.some((t) => tokens.has(t));
}

function licenseAddress(c: LicenseCandidate): string {
  const place = [c.city, c.stateCode, c.zip].filter(Boolean).join(" ");
  return [c.street, place].filter(Boolean).join(", ");
}

function personRow(c: LicenseCandidate, market: Market): PersonRow {
  return {
    state: c.state,
    name: `${c.firstName} ${c.lastName}`,
    firstName: c.firstName,
    lastName: c.lastName,
    city: c.city,
    stateCode: c.stateCode,
    market,
    licenseNumber: c.licenseNumber,
    licensedOn: c.licensedOn,
    phone: null,
    phoneType: null,
    carrier: null,
    callerName: null,
    status: "candidate",
    dropReason: null,
  };
}

/**
 * Fetches both state lists, filters to live markets and unknown licenses,
 * then (unless mode is "list") skip traces, checks the line and caller ID,
 * and in "write" mode inserts the survivors as cold agents.
 */
export async function importNewLicensees(opts: ImportOptions): Promise<Summary> {
  const log = opts.log ?? (() => {});
  const since = isoDay(opts.since);
  const states = [...new Set(opts.states)];
  const maxTraces = Math.max(0, Math.floor(opts.maxTraces));
  const totals = emptyCounts();
  const byState: Partial<Record<StateCode, StepCounts>> = {};
  const byMarket: Record<Market, StepCounts> = {};
  for (const state of states) byState[state] = emptyCounts();

  const add = (state: StateCode, market: Market, field: keyof StepCounts, n = 1) => {
    totals[field] += n;
    (byState[state] ??= emptyCounts())[field] += n;
    (byMarket[market] ??= emptyCounts())[field] += n;
  };

  // 1. The state rosters.
  const fetched: LicenseCandidate[] = [];
  for (const state of states) {
    if (state === "CA") fetched.push(...(await fetchCaLicensees(since, log)));
    else fetched.push(...(await fetchOrLicensees(since, log)));
  }

  // 2. Live markets and already-imported licenses.
  const mk = await getMarkets();
  const liveMarkets = new Set(
    mk.order.filter((key) => {
      const def = mk.get(key);
      return def != null && (def.status === "active" || def.status === "testing");
    })
  );
  const knownRows = await db
    .select({ state: agents.licenseState, number: agents.licenseNumber })
    .from(agents)
    .where(isNotNull(agents.licenseNumber));
  const knownLicenses = new Set(knownRows.map((r) => `${r.state ?? ""}|${r.number ?? ""}`));

  const seen = new Set<string>();
  const candidates: { c: LicenseCandidate; market: Market }[] = [];
  for (const c of fetched) {
    const key = `${c.state}|${c.licenseNumber}`;
    if (seen.has(key)) continue;
    seen.add(key);
    const market = mk.marketFor({ city: c.city, state: c.stateCode });
    add(c.state, market, "fetched");
    if (market === UNASSIGNED || !liveMarkets.has(market)) {
      add(c.state, market, "outOfArea");
      continue;
    }
    if (knownLicenses.has(key)) {
      add(c.state, market, "alreadyKnown");
      continue;
    }
    add(c.state, market, "candidates");
    candidates.push({ c, market });
  }

  const ordered = candidates
    .slice()
    .sort(
      (a, b) =>
        b.c.licensedOn.localeCompare(a.c.licensedOn) ||
        a.c.lastName.localeCompare(b.c.lastName) ||
        a.c.firstName.localeCompare(b.c.firstName)
    );

  log(`${candidates.length} candidate${candidates.length === 1 ? "" : "s"} since ${since}`);

  const summary: Summary = {
    since,
    states,
    mode: opts.mode,
    totals,
    byState,
    byMarket,
    creditsCharged: 0,
    queueId: null,
    people: [],
  };

  // 3. "list" is free: show the candidates, spend nothing.
  if (opts.mode === "list") {
    summary.people = ordered.map(({ c, market }) => personRow(c, market));
    return summary;
  }

  // Oldest first for the cap: a person at the end of the 14-day window has
  // one run left before they age out, while the newest will still be there
  // next week. `ordered` itself stays newest-first for the listing.
  const capped = ordered.slice(Math.max(0, ordered.length - maxTraces));
  for (const { c, market } of ordered.slice(0, Math.max(0, ordered.length - maxTraces))) {
    add(c.state, market, "overCap");
  }
  if (capped.length === 0) return summary;
  if (!tracerfyConfigured()) throw new Error("TRACERFY_API_KEY is not set");
  if (!callerLookupConfigured()) throw new Error("TWILIO_API_KEY_SID / TWILIO_API_KEY_SECRET are not set");

  // 4. One Tracerfy batch for the capped candidates.
  const trace = await tracePeople(
    capped.map(({ c }) => c),
    log
  );
  summary.creditsCharged = trace.creditsCharged;
  summary.queueId = trace.queueId || null;

  // 5. Phone, line and caller-ID checks; collect insert rows in write mode.
  const phoneRows = await db.select({ phone: agents.phone }).from(agents).where(isNotNull(agents.phone));
  const usedPhones = new Set(phoneRows.map((r) => tenDigits(r.phone)).filter((d): d is string => d !== null));

  const now = new Date();
  const toInsert: { row: PersonRow; candidate: LicenseCandidate; digits: string; carrier: string | null; callerName: string | null }[] =
    [];

  for (const { c, market } of capped) {
    add(c.state, market, "traced");
    const row = personRow(c, market);
    const outcome = trace.hits.get(c.licenseNumber);
    if (!outcome?.phone) {
      row.status = "dropped";
      row.dropReason = "no phone from Tracerfy";
      summary.people.push(row);
      continue;
    }

    add(c.state, market, "hits");
    row.phone = outcome.phone;

    const info = await lookupCallerInfo(outcome.phone);
    row.phoneType = info.type;
    row.carrier = info.carrier;
    row.callerName = info.callerName;
    log(`${row.name} ${outcome.phone}: ${info.type}${info.callerName ? ` (${info.callerName})` : ""}`);

    if (info.type !== "mobile") {
      add(c.state, market, "notMobile");
      row.status = "dropped";
      row.dropReason = `Twilio line type ${info.type}`;
      summary.people.push(row);
      continue;
    }
    if (!callerSharesName(info.callerName, c.firstName, c.lastName)) {
      add(c.state, market, "callerMismatch");
      row.status = "dropped";
      row.dropReason = `caller ID ${info.callerName}`;
      summary.people.push(row);
      continue;
    }

    const digits = tenDigits(outcome.phone);
    if (!digits || usedPhones.has(digits)) {
      add(c.state, market, "phoneAlreadyUsed");
      row.status = "dropped";
      row.dropReason = "phone already on an agent";
      summary.people.push(row);
      continue;
    }
    usedPhones.add(digits);

    if (opts.mode === "trace") {
      summary.people.push(row);
      continue;
    }

    toInsert.push({ row, candidate: c, digits, carrier: info.carrier, callerName: info.callerName });
    summary.people.push(row);
  }

  // 6. "write": insert as cold agents, never disturbing an existing phone.
  if (opts.mode === "write" && toInsert.length > 0) {
    const values = toInsert.map(({ candidate: c, digits, carrier, callerName }) => ({
      name: `${c.firstName} ${c.lastName}`,
      phone: normalizePhone(digits),
      homeCity: c.city,
      brokerage: c.brokerage,
      relationshipStatus: "cold" as const,
      licenseNumber: c.licenseNumber,
      licenseState: c.state,
      licensedOn: c.licensedOn,
      licenseAddress: licenseAddress(c),
      newAgentAddedAt: now,
      phoneLineType: "mobile",
      phoneCarrier: carrier,
      phoneLineCheckedAt: now,
      phoneLineCheckedNumber: normalizePhone(digits),
      notes:
        `Newly licensed ${c.state} ${formatDateOnly(new Date(`${c.licensedOn}T00:00:00Z`))}. ` +
        `Cell from a Tracerfy skip trace of the license address; caller ID: ${callerName ?? "none"}.`,
    }));

    const inserted = await db
      .insert(agents)
      .values(values)
      .onConflictDoNothing({ target: agents.phone })
      .returning({ phone: agents.phone });
    const insertedPhones = new Set(inserted.map((r) => tenDigits(r.phone)).filter((d): d is string => d !== null));

    for (const { row, candidate: c, digits } of toInsert) {
      if (insertedPhones.has(digits)) {
        row.status = "inserted";
        row.dropReason = null;
        add(c.state, row.market, "inserted");
      } else {
        // A concurrent run took the phone between our check and the insert.
        row.status = "dropped";
        row.dropReason = "phone was taken while importing";
        add(c.state, row.market, "phoneAlreadyUsed");
      }
    }
    log(`Inserted ${insertedPhones.size} new agent${insertedPhones.size === 1 ? "" : "s"}`);
  }

  return summary;
}
