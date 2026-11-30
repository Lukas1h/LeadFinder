// Tracerfy skip trace for the new-licensee lists (tracerfy.com's batch API).
//
// One POST per run (the API's rate limit is 10 per 5 minutes): a JSON array
// with the person's address of record as both the property and the mailing
// address, then poll /v1/api/queues/ (at most once per 20 s) until the queue
// finishes and download its CSV. Billing is per hit, so a miss costs nothing.
//
// `first_name` must be the FIRST WORD ONLY: CA puts middle names in the DRE
// first-name field, and with them in the request the hit rate was ~0.
//
// The CSV echoes the input columns and adds primary_phone/primary_phone_type
// and Mobile-1…Landline-3. We match rows back to licensees by address, city,
// state and name because JSON input's CSV output drops the zip columns.

import { parse } from "csv-parse/sync";
import { normalizePhone } from "@/lib/normalize";
import { cleanText, type LicenseCandidate } from "./dre";

const TRACE_URL = "https://tracerfy.com/v1/api/trace/";
const QUEUES_URL = "https://tracerfy.com/v1/api/queues/";
const USER_AGENT = "LeadFinder/1.0 (+https://realestate.lukashahn.art)";
/** The queues endpoint is limited to one call per 20 seconds. */
const POLL_MS = 20_000;
/** Give a batch up to 9 minutes; a normal one finishes in under two. */
const POLL_TIMEOUT_MS = 9 * 60_000;

export class TracerfyError extends Error {}

export function tracerfyConfigured(): boolean {
  return !!process.env.TRACERFY_API_KEY;
}

/** What Tracerfy found for one person (a row with no phone is a free miss). */
export interface TraceOutcome {
  phone: string | null;
  primaryPhone: string | null;
  primaryPhoneType: string | null;
  mobile1: string | null;
}

export interface TraceResult {
  queueId: string;
  /** The queue's credits_deducted (per hit; misses are free). */
  creditsCharged: number;
  /** Keyed by licenseNumber; a missing key means Tracerfy returned no row. */
  hits: Map<string, TraceOutcome>;
  /** Rows in the downloaded CSV. */
  rows: number;
}

interface QueueInfo {
  id?: string | number;
  queue_id?: string | number;
  pending?: boolean;
  download_url?: string | null;
  credits_deducted?: number | string | null;
  rows_uploaded?: number;
}

function authHeaders(extra: Record<string, string> = {}): Record<string, string> {
  return { Authorization: `Bearer ${process.env.TRACERFY_API_KEY}`, "User-Agent": USER_AGENT, ...extra };
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function tenDigits(raw: string | null | undefined): string | null {
  const digits = cleanText(raw)
    .replace(/\D/g, "")
    .replace(/^1(\d{10})$/, "$1");
  return digits.length === 10 ? digits : null;
}

/**
 * The phone to use: primary_phone when it's a Mobile, else Mobile-1 (a
 * primary_phone marked Landline means Tracerfy's best number is an office
 * line, so take the first listed mobile instead).
 */
function pickPhone(row: Map<string, string>): TraceOutcome {
  const primaryRaw = row.get("primary_phone") ?? "";
  const primaryType = cleanText(row.get("primary_phone_type") ?? "");
  const mobileRaw = row.get("mobile-1") ?? "";

  const primary = tenDigits(primaryRaw);
  const mobile = tenDigits(mobileRaw);
  const chosen = primary && primaryType.toLowerCase() === "mobile" ? primary : mobile;

  return {
    phone: chosen ? normalizePhone(chosen) : null,
    primaryPhone: primary ? normalizePhone(primary) : null,
    primaryPhoneType: primaryType || null,
    mobile1: mobile ? normalizePhone(mobile) : null,
  };
}

/** Address key for matching Tracerfy's echoed row to the person we sent. */
function addressKey(address: string, city: string, state: string): string {
  const norm = (value: string) =>
    cleanText(value)
      .toUpperCase()
      .replace(/[^A-Z0-9 ]/g, "")
      .replace(/\s+/g, " ")
      .trim();
  return `${norm(address)}|${norm(city)}|${cleanText(state).toUpperCase()}`;
}

function rowGetter(row: Record<string, string>): Map<string, string> {
  const map = new Map<string, string>();
  for (const [key, value] of Object.entries(row)) map.set(key.trim().toLowerCase(), value ?? "");
  return map;
}

/** First non-blank value among a row's possible column spellings. */
function rowValue(row: Map<string, string>, ...keys: string[]): string {
  for (const key of keys) {
    const value = row.get(key);
    if (value != null && value.trim()) return value;
  }
  return "";
}

/**
 * Matches the downloaded CSV back to the people we sent and picks each
 * person's phone. Exported so the parsing can be checked without a live trace.
 */
export function parseTraceCsv(csv: string, people: LicenseCandidate[]): { hits: Map<string, TraceOutcome>; rows: number } {
  const rows = parse(csv, {
    columns: true,
    skip_empty_lines: true,
    relax_column_count: true,
    skip_records_with_error: true,
    bom: true,
  }) as Record<string, string>[];

  // Match each CSV row back to the person we sent. Address + city + state is
  // the strong key; a name check resolves two licensees at one address.
  const byFull = new Map<string, LicenseCandidate[]>();
  const byAddress = new Map<string, LicenseCandidate[]>();
  for (const p of people) {
    const full = addressKey(p.street, p.city, p.stateCode);
    const addressOnly = full.split("|")[0];
    byFull.set(full, [...(byFull.get(full) ?? []), p]);
    byAddress.set(addressOnly, [...(byAddress.get(addressOnly) ?? []), p]);
  }
  const used = new Set<string>();
  const hits = new Map<string, TraceOutcome>();

  for (const raw of rows) {
    const row = rowGetter(raw);
    const address = rowValue(row, "address", "street", "property_address");
    const city = rowValue(row, "city");
    const state = rowValue(row, "state");
    const fullKey = addressKey(address, city, state);
    const addressOnly = fullKey.split("|")[0];
    const candidates = (byFull.get(fullKey) ?? byAddress.get(addressOnly) ?? []).filter((p) => !used.has(p.licenseNumber));
    if (candidates.length === 0) continue;

    const first = cleanText(rowValue(row, "first_name", "first name")).toLowerCase();
    const last = cleanText(rowValue(row, "last_name", "last name")).toLowerCase();
    const person =
      candidates.find((p) => p.firstName.toLowerCase() === first && p.lastName.toLowerCase() === last) ??
      candidates.find((p) => p.lastName.toLowerCase() === last) ??
      candidates[0];

    used.add(person.licenseNumber);
    hits.set(person.licenseNumber, pickPhone(row));
  }

  return { hits, rows: rows.length };
}

/**
 * Traces every candidate in one batch. Throws on an API failure (bad key,
 * insufficient credits, timeout) rather than returning partial results.
 */
export async function tracePeople(people: LicenseCandidate[], log: (line: string) => void = () => {}): Promise<TraceResult> {
  if (people.length === 0) return { queueId: "", creditsCharged: 0, hits: new Map(), rows: 0 };
  if (!tracerfyConfigured()) throw new TracerfyError("TRACERFY_API_KEY is not set");

  const records = people.map((p) => ({
    address: p.street,
    city: p.city,
    state: p.stateCode,
    zip: p.zip,
    first_name: p.firstName,
    last_name: p.lastName,
    mail_address: p.street,
    mail_city: p.city,
    mail_state: p.stateCode,
    mailing_zip: p.zip,
  }));

  const form = new FormData();
  form.set("json_data", JSON.stringify(records));
  form.set("address_column", "address");
  form.set("city_column", "city");
  form.set("state_column", "state");
  form.set("zip_column", "zip");
  form.set("first_name_column", "first_name");
  form.set("last_name_column", "last_name");
  form.set("mail_address_column", "mail_address");
  form.set("mail_city_column", "mail_city");
  form.set("mail_state_column", "mail_state");
  form.set("mailing_zip_column", "mailing_zip");
  form.set("trace_type", "normal");

  log(`Tracerfy: submitting ${records.length} trace${records.length === 1 ? "" : "s"}…`);
  const submit = await fetch(TRACE_URL, {
    method: "POST",
    headers: authHeaders(),
    body: form,
    signal: AbortSignal.timeout(120_000),
  });
  const submitBody = await submit.text();
  if (!submit.ok) throw new TracerfyError(`Tracerfy ${submit.status}: ${submitBody.slice(0, 300)}`);
  let submitted: QueueInfo;
  try {
    submitted = JSON.parse(submitBody) as QueueInfo;
  } catch {
    throw new TracerfyError(`Tracerfy returned no JSON: ${submitBody.slice(0, 300)}`);
  }
  const queueId = submitted.queue_id ?? submitted.id;
  if (queueId == null) throw new TracerfyError(`Tracerfy returned no queue id: ${submitBody.slice(0, 300)}`);
  log(`Tracerfy: queue ${queueId} queued${submitted.rows_uploaded ? ` (${submitted.rows_uploaded} rows)` : ""}`);

  const deadline = Date.now() + POLL_TIMEOUT_MS;
  let queue: QueueInfo | undefined;
  while (Date.now() < deadline) {
    await delay(POLL_MS);
    const poll = await fetch(QUEUES_URL, { headers: authHeaders(), signal: AbortSignal.timeout(30_000) });
    if (poll.status === 429) {
      log("Tracerfy: queues rate-limited, waiting…");
      continue;
    }
    if (!poll.ok) throw new TracerfyError(`Tracerfy queues ${poll.status}: ${(await poll.text()).slice(0, 300)}`);
    const body = (await poll.json()) as QueueInfo[] | { results?: QueueInfo[] };
    const list = Array.isArray(body) ? body : (body.results ?? []);
    queue = list.find((q) => String(q.id ?? q.queue_id) === String(queueId));
    if (!queue) {
      log(`Tracerfy: queue ${queueId} not in the list yet…`);
      continue;
    }
    if (queue.pending === false && queue.download_url) break;
    log(`Tracerfy: queue ${queueId} still pending…`);
  }

  if (!queue || queue.pending !== false || !queue.download_url) {
    throw new TracerfyError(`Tracerfy queue ${queueId} didn't finish within ${Math.round(POLL_TIMEOUT_MS / 60_000)} minutes`);
  }

  const creditsCharged = Number(queue.credits_deducted ?? 0);
  log(`Tracerfy: queue ${queueId} done, ${creditsCharged} credit${creditsCharged === 1 ? "" : "s"} charged — downloading`);

  // The CDN download URL rejects the Authorization header.
  const download = await fetch(queue.download_url, {
    headers: { "User-Agent": USER_AGENT },
    signal: AbortSignal.timeout(120_000),
  });
  if (!download.ok) throw new TracerfyError(`Tracerfy download answered ${download.status} ${download.statusText}`);
  const csv = await download.text();
  const { hits, rows } = parseTraceCsv(csv, people);

  const withPhone = [...hits.values()].filter((h) => h.phone).length;
  log(`Tracerfy: ${withPhone} of ${people.length} have a phone (${rows} rows in the CSV)`);
  return { queueId: String(queueId), creditsCharged, hits, rows };
}
