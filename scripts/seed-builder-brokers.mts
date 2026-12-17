/**
 * Seeds the `builder_brokers` table with the code defaults
 * (DEFAULT_BUILDER_BROKERS / DEFAULT_CORPORATE_BROKERS in
 * src/lib/builderBrokers.ts). Idempotent: existing rows (including any Lukas
 * added, renamed, deactivated or deleted in Settings) are never overwritten
 * or resurrected — a row he deleted stays deleted, because the insert is
 * ON CONFLICT DO NOTHING on normalized_name and only ever adds names that
 * aren't on the list at all. (A name deleted here whose normalized form is
 * gone will be re-added by this script if run again; delete via Settings and
 * don't re-run the seed for it.)
 *
 *   npx tsx scripts/seed-builder-brokers.mts
 */
import { config } from "dotenv";
config({ path: ".env.local", quiet: true });

const { db } = await import("@/db");
const { builderBrokers } = await import("@/db/schema");
const { DEFAULT_BUILDER_BROKERS, DEFAULT_CORPORATE_BROKERS, normalizeBrokerName } = await import(
  "@/lib/builderBrokers"
);

const values = [
  ...DEFAULT_BUILDER_BROKERS.map((name) => ({ name, normalizedName: normalizeBrokerName(name), kind: "builder" })),
  ...DEFAULT_CORPORATE_BROKERS.map((name) => ({ name, normalizedName: normalizeBrokerName(name), kind: "corporate" })),
];

const inserted = await db
  .insert(builderBrokers)
  .values(values)
  .onConflictDoNothing({ target: builderBrokers.normalizedName })
  .returning({ name: builderBrokers.name });

console.log(`Seeded ${inserted.length} new broker(s): ${inserted.map((r) => r.name).join(", ") || "(none — table already complete)"}`);

const all = await db.select({ kind: builderBrokers.kind, active: builderBrokers.active }).from(builderBrokers);
const activeBuilders = all.filter((r) => r.active && r.kind !== "corporate").length;
const activeCorporates = all.filter((r) => r.active && r.kind === "corporate").length;
console.log(`Table now: ${all.length} row(s), ${activeBuilders} active builder(s), ${activeCorporates} active corporate.`);

process.exit(0);
