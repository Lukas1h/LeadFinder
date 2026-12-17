/**
 * Replays the builder/corporate unlikely rules (src/lib/leadSections.ts) over
 * recent listings and prints what would change, with seeded-random samples
 * both ways for eyeballing before trusting the filter.
 *
 *   npx tsx scripts/builder-filter-audit.mts                  # last 60 days, read-only
 *   npx tsx scripts/builder-filter-audit.mts --days=30 --seed=7
 *   npx tsx scripts/builder-filter-audit.mts --write          # also store the new sections/reasons
 *
 * Read-only by default: nothing is written unless --write is passed, in
 * which case refreshLeadSections stores lead_section + unlikely_reason for
 * every listing in the window (the same recompute the Leads page does on
 * load, just for the whole window at once).
 *
 * "Newly excluded" = the builder rules fire (hard code, or enough soft
 * signals including a strong one) but the stored lead_section is not
 * unlikely yet. "Passed" samples are
 * listings the builder rules let through that aren't unlikely either — the
 * ones Lukas would actually text — with their (0 or 1) soft signals shown so
 * near-misses are visible.
 */
import { config } from "dotenv";
import type { LeadSectionInput } from "../src/lib/leadSections";

config({ path: ".env.local", quiet: true });

const { db } = await import("@/db");
const { listings } = await import("@/db/schema");
const { gte, sql } = await import("drizzle-orm");
const { getBuilderBrokerConfig } = await import("@/lib/builderBrokers");
const {
  agentListingCounts60d,
  agentNameKey,
  builderHardCodes,
  builderSoftSignals,
  isBuilderExcluded,
  isBuilderListing,
  refreshLeadSections,
  BUILDER_AGENT_VOLUME_THRESHOLD,
} = await import("@/lib/leadSections");

const arg = (name: string) => process.argv.find((a) => a.startsWith(`--${name}=`))?.split("=")[1];
const DAYS = Math.max(1, Number(arg("days") ?? 60));
const SEED = Number(arg("seed") ?? 42);
const SAMPLE = Math.max(0, Number(arg("sample") ?? 25));
const WRITE = process.argv.includes("--write");

// Deterministic shuffle (mulberry32) so a sample can be re-drawn by seed.
function seededShuffle<T>(items: T[], seed: number): T[] {
  let state = seed >>> 0;
  const rand = () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let x = state;
    x = Math.imul(x ^ (x >>> 15), x | 1);
    x ^= x + Math.imul(x ^ (x >>> 7), x | 61);
    return ((x ^ (x >>> 14)) >>> 0) / 4294967296;
  };
  const out = [...items];
  for (let i = out.length - 1; i > 0; i--) {
    const j = Math.floor(rand() * (i + 1));
    [out[i], out[j]] = [out[j], out[i]];
  }
  return out;
}

const cutoff = new Date(Date.now() - DAYS * 24 * 60 * 60 * 1000);
const brokerConfig = await getBuilderBrokerConfig();
const rows = await db
  .select({
    id: listings.id,
    address: listings.address,
    city: listings.city,
    price: listings.price,
    brokerName: listings.brokerName,
    agentName: listings.agentName,
    listingUrl: listings.listingUrl,
    scoreReasoning: listings.scoreReasoning,
    photoCount: listings.photoCount,
    photoArrayLen: sql<number>`coalesce(array_length(${listings.photos}, 1), 0)`,
    isComingSoon: listings.isComingSoon,
    leadSection: listings.leadSection,
    unlikelyReason: listings.unlikelyReason,
    status: listings.status,
  })
  .from(listings)
  .where(gte(listings.foundAt, cutoff));

const agentCounts = await agentListingCounts60d(rows.map((r) => r.agentName));

interface Evaluated {
  row: (typeof rows)[number];
  hard: string[];
  soft: string[];
  excluded: boolean;
  input: LeadSectionInput;
}

const evaluated: Evaluated[] = rows.map((row) => {
  const input: LeadSectionInput = {
    price: row.price,
    score: null,
    brokerName: row.brokerName,
    agentName: row.agentName,
    address: row.address,
    listingUrl: row.listingUrl,
    scoreReasoning: row.scoreReasoning,
    photoCount: row.photoCount ?? row.photoArrayLen,
    isComingSoon: row.isComingSoon,
    agentListingCount60d: agentCounts.get(agentNameKey(row.agentName)) ?? null,
    builderBrokers: brokerConfig.builders,
    corporateBrokers: brokerConfig.corporates,
  };
  const hard = builderHardCodes(input);
  const soft = builderSoftSignals(input);
  return { row, hard, soft, excluded: isBuilderExcluded(input), input };
});

const countBy = (keys: string[]) => {
  const out = new Map<string, number>();
  for (const k of keys) out.set(k, (out.get(k) ?? 0) + 1);
  return [...out.entries()].sort((a, b) => b[1] - a[1]);
};

console.log(`Builder-filter audit — ${rows.length} listings found in the last ${DAYS} days (since ${cutoff.toISOString().slice(0, 10)})`);
console.log(`Active list: ${brokerConfig.builders.length} builders, ${brokerConfig.corporates.length} corporate.\n`);

const hardCounts = countBy(evaluated.flatMap((e) => e.hard));
console.log("Hard rules firing:");
for (const [code, c] of hardCounts) console.log(`  ${String(c).padStart(5)}  ${code}`);

const signalCounts = countBy(evaluated.flatMap((e) => e.soft));
console.log("\nSoft signals present (each needs a second signal to exclude):");
for (const [sig, c] of signalCounts) console.log(`  ${String(c).padStart(5)}  ${sig}`);

const softExcluded = evaluated.filter((e) => e.hard.length === 0 && e.excluded);
console.log(`\nSoft-only exclusions (no hard code, 2+ signals): ${softExcluded.length}`);
for (const [combo, c] of countBy(softExcluded.map((e) => e.soft.join("+"))).slice(0, 10)) {
  console.log(`  ${String(c).padStart(5)}  ${combo}`);
}

const newlyExcluded = evaluated.filter((e) => e.excluded && e.row.leadSection !== "unlikely");
console.log(`\nNewly excluded (builder rules fire, stored section is not unlikely): ${newlyExcluded.length}`);
for (const [section, c] of countBy(newlyExcluded.map((e) => e.row.leadSection ?? "(null)"))) {
  console.log(`  ${String(c).padStart(5)}  currently: ${section}`);
}

console.log(`\nAgents at ${BUILDER_AGENT_VOLUME_THRESHOLD}+ listings/${DAYS}d under a builder-ish broker:`);
const volumeAgents = [...agentCounts.entries()]
  .filter(([, c]) => c >= BUILDER_AGENT_VOLUME_THRESHOLD)
  .map(([key, c]) => ({ key, c }))
  .filter(({ key }) => {
    const sample = evaluated.find((e) => agentNameKey(e.row.agentName) === key);
    return sample ? isBuilderListing(sample.row.brokerName, brokerConfig.builders) : false;
  })
  .sort((a, b) => b.c - a.c);
for (const { key, c } of volumeAgents.slice(0, 15)) {
  const sample = evaluated.find((e) => agentNameKey(e.row.agentName) === key);
  console.log(`  ${String(c).padStart(3)}  ${sample?.row.agentName ?? key} | ${sample?.row.brokerName ?? "?"}`);
}

const fmt = (e: Evaluated) => {
  const r = e.row;
  const why = e.hard.length ? e.hard.join(";") : `soft:${e.soft.join("+")}`;
  const signals = e.soft.length ? ` [soft: ${e.soft.join(", ")}]` : "";
  return `  [${r.leadSection ?? "null"}${r.status !== "new" ? `/${r.status}` : ""}] ${r.address ?? "(no address)"} | ${r.brokerName ?? "(no broker)"} | ${r.agentName ?? "(no agent)"} | $${r.price?.toLocaleString() ?? "?"} | photos=${r.photoCount ?? r.photoArrayLen}${r.isComingSoon ? " coming-soon" : ""}\n      ${why}${signals}\n      ${r.listingUrl ?? ""}`;
};

console.log(`\n— Random ${SAMPLE} newly excluded (seed ${SEED}) —`);
for (const e of seededShuffle(newlyExcluded, SEED).slice(0, SAMPLE)) console.log(fmt(e));

const passed = evaluated.filter((e) => !e.excluded && e.row.leadSection !== "unlikely");
console.log(`\n— Random ${SAMPLE} passed the builder filter and are not unlikely (seed ${SEED}) —`);
for (const e of seededShuffle(passed, SEED + 1).slice(0, SAMPLE)) console.log(fmt(e));

if (WRITE) {
  const ids = rows.map((r) => r.id);
  const before = new Map(rows.map((r) => [r.id, r.leadSection]));
  let intoUnlikely = 0;
  let outOfUnlikely = 0;
  for (let i = 0; i < ids.length; i += 500) {
    const chunk = ids.slice(i, i + 500);
    const after = await refreshLeadSections(chunk, undefined, { brokerConfig });
    for (const id of chunk) {
      const was = before.get(id) === "unlikely";
      const now = after.get(id) === "unlikely";
      if (!was && now) intoUnlikely++;
      if (was && !now) outOfUnlikely++;
    }
  }
  console.log(`\nWrote sections+reasons for ${ids.length} listings: ${intoUnlikely} moved into unlikely, ${outOfUnlikely} moved out.`);
} else {
  console.log("\nRead-only. Re-run with --write to store the recomputed sections and reasons.");
}

process.exit(0);
