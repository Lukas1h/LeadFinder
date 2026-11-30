// Newly licensed real-estate agents: pull the free CA DRE and OR OREA
// rosters, filter to Lukas's live markets, and (optionally) skip trace a cell
// number with Tracerfy and import the people as cold agents.
//
//   npx tsx --env-file=.env.local scripts/import-new-licensees.mts
//   npx tsx --env-file=.env.local scripts/import-new-licensees.mts --days 30 --states CA,OR
//   npx tsx --env-file=.env.local scripts/import-new-licensees.mts --since 2026-11-01 --max 150
//
// Default is the free "list" mode: it prints every candidate and spends
// nothing. --trace spends Tracerfy/Twilio credits but writes no database rows;
// --write does both. One Tracerfy batch per run.

import { config } from "dotenv";
config({ path: ".env.local", quiet: true });

import type { ImportMode, StateCode, StepCounts, Summary } from "../src/lib/newLicensees/import";

const { importNewLicensees } = await import("../src/lib/newLicensees/import");

const USAGE = `Usage: npx tsx --env-file=.env.local scripts/import-new-licensees.mts [options]
  --since YYYY-MM-DD   first-license date to include (default: 14 days ago)
  --days N             instead of --since: include the last N days (default 14)
  --states CA,OR       states to pull (default CA,OR)
  --trace              spend Tracerfy/Twilio credits, print what would be inserted, no DB writes
  --write              spend credits and insert the cold agents
  --max N              most people to skip trace in this run (default 150)`;

const args = process.argv.slice(2);

function fail(message: string): never {
  console.error(`${message}\n\n${USAGE}`);
  process.exit(1);
}

function flagValue(name: string): string | undefined {
  const at = args.indexOf(name);
  if (at < 0) return undefined;
  const value = args[at + 1];
  if (!value || value.startsWith("--")) fail(`${name} needs a value`);
  return value;
}

function knownFlags(): void {
  const withValue = new Set(["--since", "--days", "--states", "--max"]);
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === "--trace" || arg === "--write" || arg === "--help" || arg === "-h") continue;
    if (withValue.has(arg)) {
      i++;
      continue;
    }
    fail(`Unknown argument ${arg}`);
  }
}

knownFlags();
if (args.includes("--help") || args.includes("-h")) {
  console.log(USAGE);
  process.exit(0);
}

const sinceArg = flagValue("--since");
const daysArg = flagValue("--days");
const maxArg = flagValue("--max");
const statesArg = flagValue("--states") ?? "CA,OR";
const trace = args.includes("--trace");
const write = args.includes("--write");
if (trace && write) fail("Pick --trace or --write, not both");
const mode: ImportMode = write ? "write" : trace ? "trace" : "list";

function isoDay(date: Date): string {
  return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, "0")}-${String(date.getDate()).padStart(2, "0")}`;
}

let since: Date;
if (sinceArg) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(sinceArg)) fail("--since must be YYYY-MM-DD");
  since = new Date(`${sinceArg}T00:00:00`);
  if (Number.isNaN(since.getTime()) || isoDay(since) !== sinceArg) fail(`--since ${sinceArg} isn't a real date`);
} else {
  const days = daysArg ? Number(daysArg) : 14;
  if (!Number.isInteger(days) || days <= 0) fail("--days must be a positive whole number");
  since = new Date();
  since.setHours(0, 0, 0, 0);
  since.setDate(since.getDate() - days);
}

const states = statesArg
  .split(",")
  .map((s) => s.trim().toUpperCase())
  .filter(Boolean) as StateCode[];
if (states.length === 0 || states.some((s) => s !== "CA" && s !== "OR")) fail("--states takes CA and/or OR");

const maxTraces = maxArg ? Number(maxArg) : 150;
if (!Number.isInteger(maxTraces) || maxTraces < 0) fail("--max must be a whole number");

const counts = (c: StepCounts): string =>
  [
    [`fetched`, c.fetched],
    [`out of area`, c.outOfArea],
    [`already known`, c.alreadyKnown],
    [`candidates`, c.candidates],
    [`over cap`, c.overCap],
    [`traced`, c.traced],
    [`hits`, c.hits],
    [`not mobile`, c.notMobile],
    [`caller mismatch`, c.callerMismatch],
    [`phone used`, c.phoneAlreadyUsed],
    [`inserted`, c.inserted],
  ]
    .filter(([, n]) => (n as number) > 0)
    .map(([label, n]) => `${label} ${(n as number).toLocaleString("en-US")}`)
    .join(" · ");

function printSummary(summary: Summary): void {
  console.log("");
  console.log(`since ${summary.since} · states ${summary.states.join(", ")} · mode ${summary.mode}`);
  console.log("");

  for (const state of summary.states) {
    const c = summary.byState[state];
    if (c) console.log(`${state}  ${counts(c) || "nothing"}`);
  }

  const markets = Object.entries(summary.byMarket).sort((a, b) => b[1].candidates - a[1].candidates);
  if (markets.length > 0) {
    console.log("");
    console.log("By market:");
    for (const [market, c] of markets) console.log(`  ${market.padEnd(14)}  ${counts(c)}`);
  }

  if (summary.mode !== "list") {
    console.log("");
    console.log(`Credits charged: ${summary.creditsCharged.toLocaleString("en-US")}${summary.queueId ? ` · queue ${summary.queueId}` : ""}`);
    console.log(`Rows inserted: ${summary.totals.inserted.toLocaleString("en-US")}`);
  }

  if (summary.people.length > 0) {
    console.log("");
    const nameWidth = Math.max(4, ...summary.people.map((p) => p.name.length));
    const placeWidth = Math.max(4, ...summary.people.map((p) => `${p.city}, ${p.stateCode}`.length));
    const marketWidth = Math.max(6, ...summary.people.map((p) => p.market.length));
    const header = [
      "ST".padEnd(2),
      "Name".padEnd(nameWidth),
      "Market".padEnd(marketWidth),
      "City".padEnd(placeWidth),
      "Licensed".padEnd(10),
      "License".padEnd(10),
      "Phone".padEnd(12),
      "Line".padEnd(7),
      "Status",
    ].join("  ");
    console.log(header);
    console.log("-".repeat(header.length));
    for (const p of summary.people) {
      const line = [
        p.state.padEnd(2),
        p.name.padEnd(nameWidth),
        p.market.padEnd(marketWidth),
        `${p.city}, ${p.stateCode}`.padEnd(placeWidth),
        p.licensedOn.padEnd(10),
        p.licenseNumber.padEnd(10),
        (p.phone ?? "—").padEnd(12),
        (p.phoneType ?? "—").padEnd(7),
        p.status === "inserted" ? "inserted" : (p.dropReason ?? (summary.mode === "list" ? "" : "would insert")),
      ].join("  ");
      console.log(line);
      if (p.callerName) console.log(`${" ".repeat(2 + nameWidth + 2)}caller ID: ${p.callerName}`);
    }
  }
}

console.log(`Newly licensed — mode ${mode}, since ${isoDay(since)}, states ${states.join(", ")}${mode === "list" ? " (free)" : `, max ${maxTraces}`}`);
const summary = await importNewLicensees({
  since,
  states,
  mode,
  maxTraces,
  log: (line) => console.log(line),
});
printSummary(summary);
process.exit(0);
