// Oregon Real Estate Agency's free eLicense rosters (orea.elicense.micropact.com).
//
// Two files are needed to make a usable new-licensee list, because the
// "Recently Licensed Brokers" roster only carries the supervising firm's
// address:
//   - roster 12 "Recently Licensed Brokers - Principal Brokers and Property
//     Managers": name, license number and first-license date, a rolling ~31
//     days;
//   - roster 10 "Active Individuals": the licensee's own address of record,
//     license type and status, joined on License Number (verified 103/103).
//
// The site is ASP.NET WebForms: GET the form, POST the hidden fields back with
// both roster checkboxes ticked, read the `Roster<id>` ids from the download
// page, then GET FileDownload.aspx?Idnt=<id>&Type=Comma. No login, no fee.
// A browser User-Agent is required (403 without one).

import { parse } from "csv-parse/sync";
import { brokerageCase, cleanText, titleCase, usDateToIso, type LicenseCandidate } from "./dre";

const BASE = "https://orea.elicense.micropact.com";
const BROWSER_UA =
  "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";
const RECENT_ROSTER = 12; // Recently Licensed Brokers
const ACTIVE_ROSTER = 10; // Active Individuals

/** Minimal cookie jar: the ASP.NET form needs its session cookie back. */
class CookieJar {
  private cookies = new Map<string, string>();

  absorb(res: Response): void {
    const setCookies = (res.headers as Headers & { getSetCookie?: () => string[] }).getSetCookie?.() ?? [];
    for (const cookie of setCookies) {
      const pair = cookie.split(";")[0];
      const at = pair.indexOf("=");
      if (at > 0) this.cookies.set(pair.slice(0, at), pair.slice(at + 1));
    }
  }

  header(): string {
    return [...this.cookies].map(([name, value]) => `${name}=${value}`).join("; ");
  }
}

function formField(html: string, name: string): string {
  const m = html.match(new RegExp(`name="${name}"[^>]*value="([^"]*)"`));
  return m ? m[1] : "";
}

interface RosterRow {
  id: string;
  name: string;
}

/** The ready-for-download rows after the POST: RosterIdnt="173518" … <td>name</td>. */
function readRosterRows(html: string): RosterRow[] {
  const rows: RosterRow[] = [];
  const re = /RosterIdnt="(\d+)"[\s\S]{0,600}?<\/td>\s*<td[^>]*>([^<]*)<\/td>/g;
  for (const m of html.matchAll(re)) rows.push({ id: m[1], name: cleanText(m[2]) });
  return rows;
}

async function downloadRoster(id: string, log: (line: string) => void): Promise<string> {
  const url = `${BASE}/Lookup/FileDownload.aspx?Idnt=${id}&Type=Comma`;
  const res = await fetch(url, {
    headers: { "User-Agent": BROWSER_UA, Referer: `${BASE}/Lookup/DownloadRoster.aspx` },
    signal: AbortSignal.timeout(180_000),
  });
  if (!res.ok) throw new Error(`OREA roster ${id} answered ${res.status} ${res.statusText}`);
  const text = await res.text();
  log(`OREA: roster ${id} downloaded (${Math.round(text.length / 1024)} KB)`);
  return text;
}

/** Normalized header key: "Street / Address Line 1" -> "streetaddressline1". */
function headerKey(value: string): string {
  return cleanText(value).toLowerCase().replace(/[^a-z0-9]/g, "");
}

/** Index of each named column, so a small header reordering can't break the join. */
function columnIndex(header: string[]): Map<string, number> {
  const index = new Map<string, number>();
  header.forEach((name, i) => {
    const key = headerKey(name);
    if (key && !index.has(key)) index.set(key, i);
  });
  return index;
}

function cell(row: string[], index: Map<string, number>, key: string): string {
  const at = index.get(key);
  return at == null ? "" : cleanText(row[at]);
}

/**
 * The whole OR list, filtered to license type "B" (broker) and first-license
 * date >= since ("YYYY-MM-DD"), with each licensee's own address of record.
 */
export async function fetchOrLicensees(since: string, log: (line: string) => void = () => {}): Promise<LicenseCandidate[]> {
  log("OREA: opening the roster generator…");
  const jar = new CookieJar();
  const formUrl = `${BASE}/Lookup/GenerateRoster.aspx`;
  const formRes = await fetch(formUrl, {
    headers: { "User-Agent": BROWSER_UA, Referer: `${BASE}/` },
    signal: AbortSignal.timeout(60_000),
  });
  jar.absorb(formRes);
  if (!formRes.ok) throw new Error(`OREA roster form answered ${formRes.status} ${formRes.statusText}`);
  const form = await formRes.text();

  const body = new URLSearchParams({
    __EVENTTARGET: "",
    __EVENTARGUMENT: "",
    __VIEWSTATE: formField(form, "__VIEWSTATE"),
    __VIEWSTATEGENERATOR: formField(form, "__VIEWSTATEGENERATOR"),
    __VIEWSTATEENCRYPTED: "",
    __EVENTVALIDATION: formField(form, "__EVENTVALIDATION"),
    [`ctl00$MainContentPlaceHolder$ckbRoster${RECENT_ROSTER}`]: "on",
    [`ctl00$MainContentPlaceHolder$ckbRoster${ACTIVE_ROSTER}`]: "on",
    "ctl00$MainContentPlaceHolder$btnRosterContinue": "Continue",
    "ctl00$MainContentPlaceHolder$hfValidPage": "",
  });

  const postRes = await fetch(formUrl, {
    method: "POST",
    redirect: "manual",
    headers: {
      "User-Agent": BROWSER_UA,
      "Content-Type": "application/x-www-form-urlencoded",
      Referer: formUrl,
      Cookie: jar.header(),
    },
    body: body.toString(),
    signal: AbortSignal.timeout(120_000),
  });
  jar.absorb(postRes);

  let page = await postRes.text();
  const location = postRes.headers.get("location");
  if (!page.includes("RosterIdnt") && location) {
    const downloadRes = await fetch(new URL(location, BASE).toString(), {
      headers: { "User-Agent": BROWSER_UA, Referer: formUrl, Cookie: jar.header() },
      signal: AbortSignal.timeout(120_000),
    });
    jar.absorb(downloadRes);
    if (!downloadRes.ok) throw new Error(`OREA download list answered ${downloadRes.status} ${downloadRes.statusText}`);
    page = await downloadRes.text();
  }

  const rosters = readRosterRows(page);
  const recentId = rosters.find((r) => /recently licensed/i.test(r.name))?.id;
  const activeId = rosters.find((r) => /active individuals/i.test(r.name))?.id;
  if (!recentId || !activeId) {
    throw new Error(
      `OREA download page didn't list both rosters (found: ${rosters.map((r) => r.name || r.id).join(", ") || "none"})`
    );
  }

  const [recentCsv, activeCsv] = await Promise.all([downloadRoster(recentId, log), downloadRoster(activeId, log)]);

  // Recent licensees: First Name, Last Name, License Number, First License Date, …
  const recentRows = parse(recentCsv, {
    skip_empty_lines: true,
    relax_column_count: true,
    bom: true,
  }) as string[][];
  if (recentRows.length === 0) throw new Error("OREA recent-licensee roster is empty");
  const recentIndex = columnIndex(recentRows[0]);

  interface Preliminary {
    firstName: string;
    lastName: string;
    licensedOn: string;
    brokerage: string | null;
  }
  const prelim = new Map<string, Preliminary>();
  for (const row of recentRows.slice(1)) {
    const licensedOn = usDateToIso(cell(row, recentIndex, "firstlicensedate"));
    if (!licensedOn || licensedOn < since) continue;
    const licenseNumber = cell(row, recentIndex, "licensenumber");
    const firstName = cell(row, recentIndex, "firstname").split(" ")[0];
    const lastName = cell(row, recentIndex, "lastname");
    if (!licenseNumber || !firstName || !lastName) continue;
    const org = cell(row, recentIndex, "supervisingorganization");
    prelim.set(licenseNumber, { firstName, lastName, licensedOn, brokerage: org ? brokerageCase(org) : null });
  }

  // Active individuals: Last Name, First Name, … Street, Address Line 1,
  // Street Address, Line 2, City, State, Zip, … License Type, License Number, …
  const activeRows = parse(activeCsv, {
    skip_empty_lines: true,
    relax_column_count: true,
    bom: true,
  }) as string[][];
  if (activeRows.length === 0) throw new Error("OREA active-individuals roster is empty");
  const activeIndex = columnIndex(activeRows[0]);

  const out: LicenseCandidate[] = [];
  let missingAddress = 0;
  for (const row of activeRows.slice(1)) {
    const licenseNumber = cell(row, activeIndex, "licensenumber");
    const p = prelim.get(licenseNumber);
    if (!p) continue;
    if (cell(row, activeIndex, "licensetype") !== "B") continue;
    if (cell(row, activeIndex, "licensestatus").toUpperCase() !== "ACTIVE") continue;

    const line1 = cell(row, activeIndex, "street") || cell(row, activeIndex, "addressline1");
    const line2 = cell(row, activeIndex, "streetaddress") || cell(row, activeIndex, "line2");
    const street = [line1, line2].filter(Boolean).join(", ");
    const city = titleCase(cell(row, activeIndex, "city"));
    const stateCode = cell(row, activeIndex, "state").toUpperCase();
    if (!street || !city || !stateCode) {
      missingAddress++;
      continue;
    }

    out.push({
      state: "OR",
      firstName: titleCase(p.firstName),
      lastName: titleCase(p.lastName),
      licenseNumber,
      licensedOn: p.licensedOn,
      street: titleCase(street),
      city,
      stateCode,
      zip: cell(row, activeIndex, "zip").replace(/\s+/g, ""),
      brokerage: p.brokerage ?? (brokerageCase(cell(row, activeIndex, "businessname")) || null),
    });
  }

  log(
    `OREA: ${out.length} brokers licensed since ${since} (${prelim.size} on the recent roster` +
      `${missingAddress ? `, ${missingAddress} without an address` : ""})`
  );
  return out;
}
