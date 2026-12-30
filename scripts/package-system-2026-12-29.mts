/**
 * Puts the 2026-12-29 package system (scripts/lib/packageSystem.ts) in the
 * database: the standard pricing template's prices, and each market's
 * overrides (markets.prices) and packages (markets.pricing_menu). Prints the
 * before/after; writes only with --write, in one transaction. Idempotent.
 *
 *   npx tsx scripts/package-system-2026-12-29.mts           # dry run
 *   npx tsx scripts/package-system-2026-12-29.mts --write
 *
 * Then re-render the pricing sheets: npx tsx scripts/market-pricing-sheets.mts --write
 */
import { config } from "dotenv";
config({ path: ".env.local", quiet: true });

const { neon } = await import("@neondatabase/serverless");
const { MARKET_PRICING, STANDARD_PRICES } = await import("./lib/packageSystem");
const { cleanPricingMenu } = await import("../src/lib/pricingMenu");
const { cleanPortfolioPrices } = await import("../src/lib/portfolioPrices");

const write = process.argv.includes("--write");
const q = neon(process.env.DATABASE_URL!);

const before = await q`select key, prices, pricing_menu from markets order by key`;
const [tpl] = await q`select prices from pricing_templates where key = 'standard'`;
console.log("standard template:", JSON.stringify(tpl?.prices), "→", JSON.stringify(STANDARD_PRICES));
for (const row of before) {
  const next = MARKET_PRICING[row.key as string];
  if (!next) {
    console.log(`${row.key}: not in the package system, left alone`);
    continue;
  }
  console.log(`\n${row.key}\n  prices: ${JSON.stringify(row.prices)} → ${JSON.stringify(cleanPortfolioPrices(next.prices))}`);
  console.log(`  menu:   ${JSON.stringify(row.pricing_menu)}\n       → ${JSON.stringify(cleanPricingMenu(next.menu))}`);
}
const missing = Object.keys(MARKET_PRICING).filter((k) => !before.some((r) => r.key === k));
if (missing.length) throw new Error(`markets missing in the db: ${missing.join(", ")}`);

if (!write) {
  console.log("\nDry run. Pass --write to apply.");
  process.exit(0);
}
await q.transaction((tx) => [
  tx`update pricing_templates set prices = ${JSON.stringify(STANDARD_PRICES)}::jsonb where key = 'standard'`,
  ...Object.entries(MARKET_PRICING).map(
    ([key, v]) =>
      tx`update markets set prices = ${JSON.stringify(cleanPortfolioPrices(v.prices))}::jsonb, pricing_menu = ${JSON.stringify(cleanPricingMenu(v.menu))}::jsonb where key = ${key}`,
  ),
]);
console.log("\nWritten.");
