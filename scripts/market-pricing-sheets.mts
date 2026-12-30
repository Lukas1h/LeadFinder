/**
 * Makes each market's pricing sheet PDF from its effective prices
 * (pricing_templates + markets.prices, lib/pricingSheet.ts) and its packages
 * (markets.pricing_menu, lib/pricingMenu.ts; a market with packages always
 * gets its own sheet in the packages layout) and puts it on
 * every template that carries the regular "Hahn Media Pricing Sheet.pdf",
 * tagged with the market (PresetAttachment.market), so that market's agents
 * get their own prices and nobody gets two sheets (lib/attachments.ts
 * attachmentsForMarket). The "Featured in the Eugene Tour of Homes" line is
 * today's rule unchanged: Oregon markets (by `markets.state`) carry it, an
 * out-of-state market never does, so it always gets its own sheet. The footer
 * number comes from the market row (`markets.phone`). A market on the
 * standard prices with the line gets none (any old one is removed) and falls
 * back to the regular file. Local / regional are the regular file and are
 * never touched.
 *
 * Run it after changing a market's prices on the Markets page. Needs network
 * (Google Fonts, the QR image) and puppeteer (a devDependency), so it runs
 * locally, not on Vercel.
 *
 *   npx tsx scripts/market-pricing-sheets.mts           # dry run: says what it would do
 *   npx tsx scripts/market-pricing-sheets.mts --write   # writes the templates
 *   npx tsx scripts/market-pricing-sheets.mts --pdf-dir /tmp/sheets   # also saves the PDFs to look at
 *   npx tsx scripts/market-pricing-sheets.mts --regular --write   # also re-renders the regular
 *     (untagged) sheet from the standard prices, after the standard template changes
 */
import { config } from "dotenv";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
config({ path: ".env.local", quiet: true });

const { db } = await import("@/db");
const { messagePresets } = await import("@/db/schema");
const { eq } = await import("drizzle-orm");
const { loadMarketDefs } = await import("@/lib/marketsData");
const { MarketIndex } = await import("@/lib/markets");
const { DEFAULT_PORTFOLIO_PRICES } = await import("@/lib/portfolioPrices");
const { PRICING_SHEET_FILENAME, pricingSheetHtml } = await import("@/lib/pricingSheet");
const { LUKAS_PHONES, resolveLukasPhone } = await import("@/lib/lukasPhones");
const puppeteer = (await import("puppeteer")).default;

const write = process.argv.includes("--write");
const pdfDirArg = process.argv.indexOf("--pdf-dir");
const pdfDir = pdfDirArg > 0 ? process.argv[pdfDirArg + 1] : null;

const mk = new MarketIndex(await loadMarketDefs());
const SHEET_KEYS = ["photo", "drone", "floorPlans", "zillow3d", "reel", "socialWalkthrough", "video", "staging", "twilight"] as const;
const regular = process.argv.includes("--regular");

const browser = await puppeteer.launch();
const sheets = new Map<string, string | null>(); // market → base64 PDF, null = use the regular file
// --regular: the untagged sheet, re-rendered from the standard prices (Oregon,
// Tour of Homes line, default 541 number) and swapped into every template.
let regularSheet: string | null = null;
if (regular) {
  const page = await browser.newPage();
  await page.setContent(pricingSheetHtml(mk.prices("local"), { featured: true, menu: mk.pricingMenu("local") }), { waitUntil: "load" });
  await page.evaluate(() => document.fonts.ready);
  const pdf = Buffer.from(await page.pdf({ format: "Letter", printBackground: true }));
  await page.close();
  regularSheet = pdf.toString("base64");
  if (pdfDir) {
    fs.mkdirSync(pdfDir, { recursive: true });
    fs.writeFileSync(path.join(pdfDir, "regular.pdf"), pdf);
  }
  console.log(`Regular sheet: photo $${mk.prices("local").photo} (${Math.round(pdf.length / 1024)} KB)`);
}
for (const m of mk.shooterMarkets) {
  const prices = mk.prices(m.key);
  // A market with packages (markets.pricing_menu) always gets its own sheet.
  const menu = mk.pricingMenu(m.key);
  const custom = !!menu || SHEET_KEYS.some((k) => prices[k] !== DEFAULT_PORTFOLIO_PRICES[k]);
  // Today's rule, unchanged (HEAD): Oregon markets carry the Eugene Tour of
  // Homes line; an out-of-state market never does, so it always gets its own
  // sheet. `markets.portfolio.showTourOfHomes` is for agent pages, not this.
  const featured = m.state === "OR";
  if (!custom && featured) {
    sheets.set(m.key, null);
    console.log(`${m.label}: default prices, regular sheet`);
    continue;
  }
  // Oregon sheets use pricingSheetHtml's default 541 number (HEAD did not
  // pass one); out of state, the market's own (California → (916) 820-4640,
  // Lukas 2026-11-30).
  const e164 = featured ? null : (m.phone ?? resolveLukasPhone({ marketKey: m.key, marketState: m.state, market: m, markets: mk }));
  const phone = LUKAS_PHONES.find((p) => p.e164 === e164)?.label.split(" · ")[0];
  const page = await browser.newPage();
  await page.setContent(pricingSheetHtml(prices, { featured, phone, menu }), { waitUntil: "load" });
  await page.evaluate(() => document.fonts.ready);
  const pdf = Buffer.from(await page.pdf({ format: "Letter", printBackground: true }));
  await page.close();
  sheets.set(m.key, pdf.toString("base64"));
  if (pdfDir) {
    fs.mkdirSync(pdfDir, { recursive: true });
    fs.writeFileSync(path.join(pdfDir, `${m.key}.pdf`), pdf);
  }
  const what = menu ? `${menu.packages.map((p) => `${p.name} $${p.price}`).join(", ")}` : `video $${prices.video}, reel $${prices.reel}`;
  console.log(`${m.label}: photo $${prices.photo}, ${what}${featured ? "" : ", no Tour of Homes line"} → own sheet (${Math.round(pdf.length / 1024)} KB)`);
}
await browser.close();

const presets = await db.select({ id: messagePresets.id, name: messagePresets.name, attachments: messagePresets.attachments }).from(messagePresets);
for (const p of presets) {
  const atts = p.attachments ?? [];
  if (!atts.some((a) => a.filename === PRICING_SHEET_FILENAME && !a.market)) continue;
  let next = atts.filter((a) => !(a.filename === PRICING_SHEET_FILENAME && a.market && sheets.has(a.market)));
  if (regularSheet) next = next.map((a) => (a.filename === PRICING_SHEET_FILENAME && !a.market ? { ...a, content: regularSheet! } : a));
  for (const [market, content] of sheets) {
    if (content) next.push({ id: randomUUID(), filename: PRICING_SHEET_FILENAME, content, contentType: "application/pdf", market });
  }
  next = next.sort((a, b) => (a.market ? 1 : 0) - (b.market ? 1 : 0));
  const tagged = next.filter((a) => a.filename === PRICING_SHEET_FILENAME && a.market).map((a) => a.market);
  console.log(`${write ? "update" : "would update"} "${p.name}": market sheets → ${tagged.join(", ") || "none"}`);
  if (write) await db.update(messagePresets).set({ attachments: next }).where(eq(messagePresets.id, p.id));
}
if (!write) console.log("Dry run. Pass --write to save.");
process.exit(0);
