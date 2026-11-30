// California DRE's weekly "current licensees" file: one ~20 MB zip holding
// CurrList.csv (latin-1, ~70 MB), filtered to Salespersons licensed since a
// date. This is the free new-licensee source for California (Oregon's roster
// is orea.ts).
//
// The `LicenseCandidate` shape and the two text helpers are shared with
// orea.ts, so both state readers return exactly the same thing to import.ts.

import { unzipSync } from "fflate";
import { parse } from "csv-parse/sync";

export const CA_LICENSE_URL = "https://secure.dre.ca.gov/datafile/CurrList.zip";
const BROWSER_UA =
  "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";

/** One person on a state's new-licensee list, before market/duplicate filtering. */
export interface LicenseCandidate {
  /** Issuing state. */
  state: "CA" | "OR";
  /** First name, first word only (CA puts middle names in the DRE first-name field; Tracerfy needs the first word). */
  firstName: string;
  lastName: string;
  licenseNumber: string;
  /** First-license date, "YYYY-MM-DD". */
  licensedOn: string;
  /** Address of record, line 1 and unit joined: "3461 Fair Oaks Blvd, Ste 125". */
  street: string;
  city: string;
  /** The address's state, which for a few licensees isn't the issuing state. */
  stateCode: string;
  zip: string;
  /**
   * The brokerage they're licensed under, when the roster names one: CA's
   * employing broker (related_*; a new "NBA" salesperson has none yet), OR's
   * Supervising Organization. Null when not given.
   */
  brokerage: string | null;
}

/** A roster's ALL-CAPS brokerage, title-cased with its abbreviations kept: "Hunter Of Homes LLC". */
export function brokerageCase(value: string): string {
  return titleCase(value)
    .replace(/\b(Llc|Pllc|Pc|Llp|Dba|Re|Kw|Exp|Dc|Lpt)\b/g, (m) => (m === "Exp" ? "eXp" : m.toUpperCase()))
    .replace(/\bOf\b/g, "of")
    .replace(/\bAnd\b/g, "and");
}

/** CA's employing broker: a corporation's name, or an individual broker's "First Last". */
function employingBroker(row: Record<string, string>): string | null {
  const last = cleanText(row.related_lastname_primary);
  if (!last) return null;
  const first = cleanText(row.related_firstname_secondary);
  const name = first ? `${first} ${last}` : last;
  return name === name.toUpperCase() ? brokerageCase(name) : name;
}

/** Trim DRE/OREA padding and stray NULs. */
export function cleanText(value: string | null | undefined): string {
  return (value ?? "")
    .replace(/\u0000/g, "")
    .replace(/\s+/g, " ")
    .trim();
}

/**
 * "OCEANSIDE" -> "Oceanside", "O'BRIEN" -> "O'Brien", "SMITH-JONES" ->
 * "Smith-Jones". A value that already mixes case ("McMinnville") is left
 * alone, the same rule as lib/normalize.ts's normalizeName.
 */
export function titleCase(value: string | null | undefined): string {
  const text = cleanText(value);
  if (!text) return "";
  if (/[a-z]/.test(text) && /[A-Z]/.test(text)) return text;
  return text.replace(/[A-Za-z]+(?:['’][A-Za-z]+)*/g, (word) =>
    word
      .toLowerCase()
      .replace(/(^|[-'’])([a-z])/g, (_, prefix: string, letter: string) => prefix + letter.toUpperCase())
  );
}

/** "MM/DD/YYYY" -> "YYYY-MM-DD"; null when it isn't a real date. */
export function usDateToIso(value: string | null | undefined): string | null {
  const m = cleanText(value).match(/^(\d{1,2})\/(\d{1,2})\/(\d{4})$/);
  if (!m) return null;
  const [, mm, dd, yyyy] = m;
  return `${yyyy}-${mm.padStart(2, "0")}-${dd.padStart(2, "0")}`;
}

/** "YYYYMMDD" (the DRE format) -> "YYYY-MM-DD"; null for blanks and 00000000. */
function compactDateToIso(value: string | null | undefined): string | null {
  const d = cleanText(value);
  if (!/^\d{8}$/.test(d) || d === "00000000") return null;
  return `${d.slice(0, 4)}-${d.slice(4, 6)}-${d.slice(6)}`;
}

/** First word of a name, for Tracerfy and for the agent's "First Last" label. */
export function firstNameWord(firstName: string): string {
  return cleanText(firstName).split(" ")[0] ?? "";
}

/**
 * The whole CA list, filtered to `lic_type == "Salesperson"` and
 * `original_date_of_license >= since` ("YYYY-MM-DD").
 */
export async function fetchCaLicensees(since: string, log: (line: string) => void = () => {}): Promise<LicenseCandidate[]> {
  log("CA DRE: downloading CurrList.zip…");
  const res = await fetch(CA_LICENSE_URL, {
    headers: { "User-Agent": BROWSER_UA, Accept: "application/zip,*/*" },
    signal: AbortSignal.timeout(240_000),
  });
  if (!res.ok) throw new Error(`CA DRE answered ${res.status} ${res.statusText}`);
  const bytes = new Uint8Array(await res.arrayBuffer());

  const files = unzipSync(bytes);
  const entry = Object.keys(files).find((name) => name.toLowerCase().endsWith(".csv"));
  if (!entry) throw new Error("CA DRE zip has no CSV");
  // The DRE file is latin-1, not UTF-8 (the DRE warns about it on the page).
  const text = new TextDecoder("latin1").decode(files[entry]);

  const rows = parse(text, {
    columns: true,
    skip_empty_lines: true,
    relax_column_count: true,
    skip_records_with_error: true,
    bom: true,
  }) as Record<string, string>[];

  const out: LicenseCandidate[] = [];
  for (const row of rows) {
    if (cleanText(row.lic_type) !== "Salesperson") continue;
    const licensedOn = compactDateToIso(row.original_date_of_license);
    if (!licensedOn || licensedOn < since) continue;

    const first = firstNameWord(row.firstname_secondary);
    const last = cleanText(row.lastname_primary);
    const street = [cleanText(row.address_1), cleanText(row.address_2)].filter(Boolean).join(", ");
    const city = titleCase(row.city);
    const stateCode = cleanText(row.state).toUpperCase();
    const licenseNumber = cleanText(row.lic_number);
    if (!first || !last || !street || !city || !stateCode || !licenseNumber) continue;

    out.push({
      state: "CA",
      firstName: titleCase(first),
      lastName: titleCase(last),
      licenseNumber,
      licensedOn,
      street: titleCase(street),
      city,
      stateCode,
      zip: cleanText(row.zip_code).replace(/\s+/g, ""),
      brokerage: employingBroker(row),
    });
  }

  log(`CA DRE: ${out.length} Salespersons licensed since ${since} (${rows.length} rows in the file)`);
  return out;
}
