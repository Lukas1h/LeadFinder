/**
 * Fills each market row's new columns from the code constants that used to
 * hold the same facts (exports/cleanup-audit/04-markets.md). Dry run by
 * default; `--write` applies. Idempotent: it only fills a null/empty value
 * and never overwrites one that is already set.
 *
 *   npx tsx scripts/backfill-markets.mts           # show the per-market diff
 *   npx tsx scripts/backfill-markets.mts --write   # apply it
 *
 * What it writes:
 * - `pricing_templates`: the `standard` row = DEFAULT_PORTFOLIO_PRICES. No
 *   other template is needed today: Portland's 324/424 and Sacramento's
 *   299/399 already live in `markets.prices` as overrides, and they differ
 *   from each other as well as from standard.
 * - `markets.phone` / `website_phone`: the old lucasPhones rule (Portland
 *   971, California 916, everywhere else 541; the website never shows 541).
 * - `markets.area_slug` / `area_page`: the AREA_PAGES content for the markets
 *   that have one page (Portland, Sacramento, Coast, and Roseburg for local).
 *   Regional covers several pages, so it gets none.
 * - `markets.portfolio`: the matching portfolio template's flags plus the
 *   old `listings_street_only` / `testimonial_name_only`.
 * - `markets.outreach`: Portland's Berkshire Hathaway HomeServices NW rule as
 *   `assignedMediaBrokers`.
 * - `markets.town_phrases` + `sub_regions`: HAND_WRITTEN_PHRASES grouped by
 *   the market each town now falls in, plus ROSEBURG_AREA's Douglas County
 *   towns.
 * - `local.area_codes`: {541,458} (the home band, previously hard-coded).
 */
import { config } from "dotenv";
config({ path: ".env.local", quiet: true });

const { db } = await import("@/db");
const { markets, pricingTemplates, portfolioTemplates } = await import("@/db/schema");
const { and, eq, isNull, sql } = await import("drizzle-orm");
const { loadMarketDefs } = await import("@/lib/marketsData");
const { MarketIndex } = await import("@/lib/markets");
const { DEFAULT_PORTFOLIO_PRICES, resolvePortfolioPrices } = await import("@/lib/portfolioPrices");
const { AREA_PAGES } = await import("@/lib/areaPages");
const { HAND_WRITTEN_PHRASES } = await import("@/lib/areaPhrase");
const { ROSEBURG_AREA } = await import("@/lib/agentPage");
const { LUKAS_PHONE_541, LUKAS_PHONE_916, LUKAS_PHONE_971 } = await import("@/lib/lukasPhones");
type MarketAreaPage = import("@/db/schema").MarketAreaPage;
type MarketOutreachSettings = import("@/db/schema").MarketOutreachSettings;
type MarketPortfolioSettings = import("@/db/schema").MarketPortfolioSettings;
type MarketSubRegion = import("@/db/schema").MarketSubRegion;
type MarketRow = import("@/db/schema").MarketRow;
type MarketIndexT = import("@/lib/markets").MarketIndex;

const write = process.argv.includes("--write");

const defs = await loadMarketDefs();
const mk = new MarketIndex(defs);
const [rows, priceTemplates, portfolioTemplateRows] = await Promise.all([
  db.select().from(markets),
  db.select().from(pricingTemplates),
  db.select().from(portfolioTemplates),
]);
const byKey = new Map(rows.map((r) => [r.key, r]));

const STANDARD: { key: string; label: string; prices: typeof DEFAULT_PORTFOLIO_PRICES; notes: string } = {
  key: "standard",
  label: "Standard",
  prices: DEFAULT_PORTFOLIO_PRICES,
  notes: "Hahn Media's standard price list (lib/portfolioPrices.ts). Markets start here; markets.prices holds overrides.",
};

/** The old rule in lib/lukasPhones.ts. */
function phoneFor(m: MarketRow): string {
  if (m.key === "portland") return LUKAS_PHONE_971;
  if ((m.state ?? "").toUpperCase() === "CA") return LUKAS_PHONE_916;
  return LUKAS_PHONE_541;
}
/** The website never showed the 541 number: CA → 916, everything else → 971. */
function websitePhoneFor(m: MarketRow): string {
  return (m.state ?? "").toUpperCase() === "CA" ? LUKAS_PHONE_916 : LUKAS_PHONE_971;
}

/**
 * The one public area page a market keeps. Regional spans Eugene / Salem /
 * Medford pages, so it can't carry a single slug; those pages stay constant-
 * only until they get rows (or sub_markets) of their own.
 */
const AREA_PAGE_FOR_MARKET: Record<string, string> = {
  portland: "portland",
  sacramento: "sacramento",
  central_coast: "oregon-coast",
  local: "roseburg",
};

function areaPageContent(slug: string): MarketAreaPage | null {
  const p = AREA_PAGES.find((a) => a.slug === slug);
  if (!p) return null;
  return { title: p.title, description: p.description, intro: p.intro, region: p.region, towns: p.towns };
}

/** The portfolio template whose towns best match a market's cities (or its area page's template town). */
function templateForMarket(m: MarketRow): (typeof portfolioTemplates.$inferSelect) | null {
  const cities = new Set(Object.keys(m.cities ?? {}));
  let best: (typeof portfolioTemplates.$inferSelect) | null = null;
  let bestHits = 0;
  for (const t of portfolioTemplateRows) {
    const hits = t.towns.filter((town) => cities.has(town)).length;
    if (hits > bestHits) {
      best = t;
      bestHits = hits;
    }
  }
  if (best) return best;
  const slug = AREA_PAGE_FOR_MARKET[m.key];
  const templateTown = slug ? AREA_PAGES.find((a) => a.slug === slug)?.templateTown : null;
  return templateTown ? portfolioTemplateRows.find((t) => t.towns.includes(templateTown)) ?? null : null;
}

function portfolioAdditions(m: MarketRow): { additions: MarketPortfolioSettings; source: string | null } {
  const t = templateForMarket(m);
  const additions: MarketPortfolioSettings = {};
  const current = m.portfolio ?? {};
  const set = <K extends keyof MarketPortfolioSettings>(key: K, value: MarketPortfolioSettings[K]) => {
    if (current[key] === undefined && value !== undefined) additions[key] = value;
  };
  if (t) {
    set("streetOnly", t.content.streetOnly === true || m.listingsStreetOnly === true ? true : undefined);
    set("testimonialNameOnly", t.content.testimonialNameOnly === true || m.testimonialNameOnly === true ? true : undefined);
    set("showTourOfHomes", t.content.showTourOfHomes);
    set("showOffer", t.content.showOffer);
    set("leadPhoto", t.content.leadPhoto ?? undefined);
    set("video", t.content.video ?? undefined);
  } else if (m.listingsStreetOnly || m.testimonialNameOnly) {
    set("streetOnly", m.listingsStreetOnly ? true : undefined);
    set("testimonialNameOnly", m.testimonialNameOnly ? true : undefined);
  }
  return { additions, source: t?.name ?? null };
}

/** The Portland rule in lib/leadSections.ts, as broker names the market can match. */
function outreachAdditions(m: MarketRow): MarketOutreachSettings {
  const additions: MarketOutreachSettings = {};
  const current = m.outreach ?? {};
  if (m.key === "portland" && !(current.assignedMediaBrokers?.length)) {
    additions.assignedMediaBrokers = [
      "Berkshire Hathaway HomeServices NW",
      "Berkshire Hathaway HomeServices Northwest",
    ];
  }
  return additions;
}

const SUB_REGION_NAMES: Record<string, string> = {
  "in the Portland area": "Portland",
  "here in the Salem area": "Salem",
  "here in Roseburg": "Roseburg",
  "here in the Roseburg area": "Roseburg area",
  "here in Eugene": "Eugene",
  "here in the Eugene area": "Eugene area",
  "here around the coast": "Oregon Coast",
  "here in the Medford area": "Medford",
};

function subRegionName(phrase: string): string {
  return (
    SUB_REGION_NAMES[phrase] ??
    phrase
      .replace(/^here (?:in|around) (?:the )?/i, "")
      .replace(/^in the /i, "")
      .replace(/ area$/i, "")
      .replace(/^./, (c) => c.toUpperCase())
  );
}

// The pre-2026-12-08 wording, exactly as HEAD's lib/areaPhrase.ts computes
// it: a shooter market by its DB cities/town_phrases first, then this list,
// then "in the {City} area".
const HAND_PHRASE_BY_TOWN = new Map<string, string>();
for (const [phrase, towns] of HAND_WRITTEN_PHRASES) {
  for (const town of towns) if (!HAND_PHRASE_BY_TOWN.has(town)) HAND_PHRASE_BY_TOWN.set(town, phrase);
}
/** The exact HAND group `citiesNear` returned before the backfill. */
const HAND_GROUP_BY_TOWN = new Map<string, string[]>();
for (const [, towns] of HAND_WRITTEN_PHRASES) {
  for (const town of towns) if (!HAND_GROUP_BY_TOWN.has(town)) HAND_GROUP_BY_TOWN.set(town, towns);
}

function oldAreaPhrase(city: string, state?: string | null, index: MarketIndexT = mk): string {
  const name = city.trim();
  const own = index.shooterAreaPhrase(name.toLowerCase(), state);
  return own ?? HAND_PHRASE_BY_TOWN.get(name.toLowerCase()) ?? `in the ${name} area`;
}

/**
 * town_phrases additions per market: every HAND town gets the phrase today's
 * logic gives it, unless the market's own `area_phrase` already says exactly
 * that (Portland, Coast) — writing the town would be redundant.
 */
function pinnedTownPhrases(): Map<string, Record<string, string>> {
  const out = new Map<string, Record<string, string>>(rows.map((r) => [r.key, {}]));
  for (const [, towns] of HAND_WRITTEN_PHRASES) {
    for (const town of towns) {
      const m = byKey.get(mk.marketFor({ city: town }));
      if (!m) continue;
      if ((m.townPhrases ?? {})[town] != null) continue;
      const phrase = oldAreaPhrase(town);
      // This market already says it without a town entry.
      if (m.areaPhrase === phrase) continue;
      out.get(m.key)![town] = phrase;
    }
  }
  return out;
}

/**
 * sub_regions are kept whole exactly as `citiesNear` groups them today (one
 * entry per HAND_WRITTEN_PHRASES group), not split by market: splitting would
 * change which "recent work" cards an agent page picks. The group goes on the
 * market most of its towns fall in; groups anchored on a shooter market are
 * skipped because its `cities` already group them. Douglas County gets its own
 * entry so `agentPageRegion` still matches it, with no areaPhrase so it does
 * not change any {{area}} wording.
 */
function pinnedSubRegions(): Map<string, MarketSubRegion[]> {
  const out = new Map<string, MarketSubRegion[]>(rows.map((r) => [r.key, []]));
  for (const [phrase, towns] of HAND_WRITTEN_PHRASES) {
    const counts = new Map<string, number>();
    for (const town of towns) {
      const key = mk.marketFor({ city: town });
      counts.set(key, (counts.get(key) ?? 0) + 1);
    }
    const anchorKey = [...counts.entries()].sort((a, b) => b[1] - a[1])[0]?.[0];
    const anchor = anchorKey ? byKey.get(anchorKey) : null;
    if (!anchor || anchor.kind === "shooter") continue;
    out.get(anchor.key)!.push({ name: subRegionName(phrase), towns: [...towns], areaPhrase: phrase });
  }
  const pinned = new Set(HAND_PHRASE_BY_TOWN.keys());
  const extras = ROSEBURG_AREA.filter((town) => !pinned.has(town));
  if (extras.length > 0 && byKey.has("local")) {
    out.get("local")!.push({ name: "Roseburg - Douglas County", towns: extras });
  }
  return out;
}

const townPhrasesByMarket = pinnedTownPhrases();
const subRegionsByMarket = pinnedSubRegions();

interface MarketPlan {
  key: string;
  label: string;
  phone?: string;
  websitePhone?: string;
  areaSlug?: string;
  areaPage?: MarketAreaPage;
  areaPageFrom?: string;
  portfolio?: MarketPortfolioSettings;
  portfolioFrom?: string | null;
  outreach?: MarketOutreachSettings;
  townPhrases?: Record<string, string>;
  subRegions?: MarketSubRegion[];
  areaCodes?: string[];
  skipped: string[];
}

const plans: MarketPlan[] = rows.map((m) => {
  const plan: MarketPlan = { key: m.key, label: m.label, skipped: [] };
  if (!m.phone) plan.phone = phoneFor(m);
  if (!m.websitePhone) plan.websitePhone = websitePhoneFor(m);

  const slug = m.areaSlug ?? AREA_PAGE_FOR_MARKET[m.key];
  if (!m.areaSlug && slug) {
    plan.areaSlug = slug;
    plan.areaPageFrom = slug;
  }
  if (!m.areaPage && slug) {
    const content = areaPageContent(slug);
    if (content) {
      plan.areaPage = content;
      plan.areaPageFrom = slug;
    }
  }
  if (!slug) plan.skipped.push("no single area page (regional spans several)");

  const { additions, source } = portfolioAdditions(m);
  if (Object.keys(additions).length > 0) {
    plan.portfolio = additions;
    plan.portfolioFrom = source;
  }
  if (!source) plan.skipped.push("no one portfolio template matches the market");

  const outreach = outreachAdditions(m);
  if (Object.keys(outreach).length > 0) plan.outreach = outreach;

  const towns = townPhrasesByMarket.get(m.key) ?? {};
  if (Object.keys(towns).length > 0) plan.townPhrases = towns;
  const subs = subRegionsByMarket.get(m.key) ?? [];
  if (subs.length > 0) {
    if ((m.subRegions ?? []).length === 0) plan.subRegions = subs;
    else plan.skipped.push("sub_regions already set");
  }

  if (m.key === "local" && (m.areaCodes ?? []).length === 0) plan.areaCodes = ["541", "458"];
  return plan;
});

const standard = priceTemplates.find((t) => t.key === "standard");
const standardNeeded = !standard;
const marketTemplateMissing = rows
  .map((m) => m.pricingTemplate ?? "standard")
  .filter((key) => key !== "standard" && !priceTemplates.some((t) => t.key === key));

function diff(label: string, before: unknown, after: unknown): string {
  const b = before == null || (Array.isArray(before) && before.length === 0) || (typeof before === "object" && before != null && Object.keys(before).length === 0)
    ? "(empty)"
    : JSON.stringify(before);
  return `  ${label}: ${b} → ${JSON.stringify(after)}`;
}

console.log(`backfill-markets: ${rows.length} markets, ${priceTemplates.length} pricing templates, ${portfolioTemplateRows.length} portfolio templates${write ? " — WRITING" : " — dry run"}`);
if (standardNeeded) console.log(`  pricing_templates: + standard (${Object.keys(DEFAULT_PORTFOLIO_PRICES).length} prices)`);
else console.log(`  pricing_templates: standard exists (${standard!.label}) — left untouched`);
if (marketTemplateMissing.length > 0) console.log(`  WARNING: markets point at missing pricing templates: ${marketTemplateMissing.join(", ")}`);

let changes = 0;
for (const plan of plans) {
  const m = byKey.get(plan.key)!;
  const lines: string[] = [];
  if (plan.phone) lines.push(diff("phone", m.phone, plan.phone));
  if (plan.websitePhone) lines.push(diff("website_phone", m.websitePhone, plan.websitePhone));
  if (plan.areaSlug) lines.push(diff("area_slug", m.areaSlug, plan.areaSlug));
  if (plan.areaPage) lines.push(`  area_page: (empty) → ${plan.areaPage.title} [${plan.areaPageFrom}]`);
  if (plan.portfolio) lines.push(diff(`portfolio (${plan.portfolioFrom ?? "row flags"})`, m.portfolio, plan.portfolio));
  if (plan.outreach) lines.push(diff("outreach", m.outreach, plan.outreach));
  if (plan.areaCodes) lines.push(diff("area_codes", m.areaCodes, plan.areaCodes));
  if (plan.townPhrases) {
    const n = Object.keys(plan.townPhrases).length;
    lines.push(`  town_phrases: +${n} (${Object.entries(plan.townPhrases).slice(0, 4).map(([t, p]) => `${t} → "${p}"`).join(", ")}${n > 4 ? ", …" : ""})`);
  }
  if (plan.subRegions) {
    lines.push(`  sub_regions: +${plan.subRegions.length} (${plan.subRegions.map((s) => `${s.name}: ${s.towns.length}`).join(", ")})`);
  }
  if (lines.length === 0) {
    console.log(`\n${plan.key} (${plan.label})\n  (nothing to fill)${plan.skipped.length ? ` — ${plan.skipped.join("; ")}` : ""}`);
    continue;
  }
  changes++;
  console.log(`\n${plan.key} (${plan.label})`);
  for (const line of lines) console.log(line);
  if (plan.skipped.length > 0) console.log(`  skipped: ${plan.skipped.join("; ")}`);
}

// --- verification: today's wording and prices must not change ---------------
const wouldBeTemplatePrices = standardNeeded ? DEFAULT_PORTFOLIO_PRICES : (standard?.prices ?? {});
const wouldBeDefs = defs.map((d) => {
  const plan = plans.find((p) => p.key === d.key)!;
  return {
    ...d,
    phone: d.phone ?? plan.phone ?? null,
    websitePhone: d.websitePhone ?? plan.websitePhone ?? null,
    areaSlug: d.areaSlug ?? plan.areaSlug ?? null,
    areaPage: d.areaPage ?? plan.areaPage ?? null,
    portfolio: { ...d.portfolio, ...(plan.portfolio ?? {}) },
    outreach: { ...d.outreach, ...(plan.outreach ?? {}) },
    areaCodes: plan.areaCodes ?? d.areaCodes,
    townPhrases: { ...d.townPhrases, ...(plan.townPhrases ?? {}) },
    subRegions: plan.subRegions ?? d.subRegions,
    templatePrices: d.pricingTemplate === "standard" ? wouldBeTemplatePrices : d.templatePrices,
  };
});
const newMk = new MarketIndex(wouldBeDefs);

/** The new dual-read: areaPhraseForCity (all markets) then the same constant fallback. */
function newAreaPhrase(city: string, state?: string | null): string {
  const name = city.trim();
  const own = newMk.areaPhraseForCity(name.toLowerCase(), state);
  return own ?? HAND_PHRASE_BY_TOWN.get(name.toLowerCase()) ?? `in the ${name} area`;
}

const phrasePairs: { label: string; town: string; state?: string | null }[] = [];
for (const m of rows) {
  for (const town of Object.keys(m.cities ?? {})) {
    phrasePairs.push({ label: `${m.key}/${town}`, town, state: m.state });
  }
}
const handTowns = [...HAND_PHRASE_BY_TOWN.keys()];
for (const town of handTowns) phrasePairs.push({ label: `hand/${town}`, town });

const phraseDiffs: string[] = [];
console.log("\n=== {{area}} verification: OLD (HEAD logic + current DB) vs NEW (dual-read on would-be rows) ===");
for (const pair of phrasePairs) {
  const oldPhrase = oldAreaPhrase(pair.town, pair.state);
  const newPhrase = newAreaPhrase(pair.town, pair.state);
  const ok = oldPhrase === newPhrase;
  if (!ok) phraseDiffs.push(`${pair.label}: OLD "${oldPhrase}" != NEW "${newPhrase}"`);
  console.log(`${pair.label}: OLD "${oldPhrase}" | NEW "${newPhrase}" | ${ok ? "OK" : "DIFF"}`);
}

// citiesNear drives which "recent work" cards an agent page picks, so the
// sub_region regrouping must not change it either.
const nearDiffs: string[] = [];
for (const pair of phrasePairs) {
  const name = pair.town.trim().toLowerCase();
  const oldGroup = mk.shooterCitiesNear(name) ?? HAND_GROUP_BY_TOWN.get(name) ?? [name];
  const newGroup = newMk.shooterCitiesNear(name) ?? newMk.subRegionTownsNear(name) ?? HAND_GROUP_BY_TOWN.get(name) ?? [name];
  if (JSON.stringify(oldGroup) !== JSON.stringify(newGroup)) {
    nearDiffs.push(`${pair.label}: OLD ${JSON.stringify(oldGroup)} != NEW ${JSON.stringify(newGroup)}`);
  }
}
console.log(`\ncitiesNear (recent-work grouping): ${phrasePairs.length} towns, ${nearDiffs.length} differences`);

const priceDiffs: string[] = [];
console.log("\n=== effective prices: OLD (HEAD MarketIndex.prices) vs NEW (defaults <- template <- overrides) ===");for (const m of rows) {
  const oldPrices = resolvePortfolioPrices(m.prices);
  const newPrices = newMk.prices(m.key);
  const oldJson = JSON.stringify(oldPrices);
  const newJson = JSON.stringify(newPrices);
  const ok = oldJson === newJson;
  if (!ok) priceDiffs.push(`${m.key}: OLD ${oldJson} != NEW ${newJson}`);
  console.log(`${m.key}: OLD ${oldJson} | NEW ${newJson} | ${ok ? "OK" : "DIFF"}`);
}

// The agent-page path also layers a link's/content template's prices below the
// market's; check that too, because the pricing template now sits in that stack.
let pagePriceDiffs = 0;
for (const m of rows) {
  const t = templateForMarket(m);
  const oldPage = resolvePortfolioPrices({ ...t?.content.prices, ...m.prices });
  const newPage = resolvePortfolioPrices({
    ...t?.content.prices,
    ...(wouldBeDefs.find((d) => d.key === m.key)?.templatePrices ?? {}),
    ...m.prices,
  });
  if (JSON.stringify(oldPage) !== JSON.stringify(newPage)) pagePriceDiffs++;
}
console.log(`agent-page stack (template content + market): ${pagePriceDiffs === 0 ? "OK, 0 differences" : `${pagePriceDiffs} DIFFERENCES`}`);

if (phraseDiffs.length > 0 || nearDiffs.length > 0 || priceDiffs.length > 0 || pagePriceDiffs > 0) {
  console.error("\nABORTING: the backfill would change what an agent sees.");
  for (const d of phraseDiffs) console.error(`  ${d}`);
  for (const d of nearDiffs) console.error(`  ${d}`);
  for (const d of priceDiffs) console.error(`  ${d}`);
  if (pagePriceDiffs > 0) console.error(`  agent-page prices: ${pagePriceDiffs} market(s) differ`);
  process.exit(1);
}
console.log(`\nVERIFICATION PASSED: ${phrasePairs.length} {{area}} pairs, ${phrasePairs.length} citiesNear groups, ${rows.length} price lists, 0 differences.`);

if (!write) {
  console.log(`\n${changes} market(s) would change${standardNeeded ? " + the standard pricing template" : ""}. Dry run — pass --write to apply.`);
  process.exit(0);
}

// --- write -----------------------------------------------------------------
if (standardNeeded) {
  await db.insert(pricingTemplates).values(STANDARD).onConflictDoNothing();
  console.log(`\npricing_templates: inserted standard`);
}

for (const plan of plans) {
  const m = byKey.get(plan.key)!;
  const set: Partial<typeof markets.$inferInsert> = {};
  if (plan.phone) set.phone = plan.phone;
  if (plan.websitePhone) set.websitePhone = plan.websitePhone;
  if (plan.areaSlug) set.areaSlug = plan.areaSlug;
  if (plan.areaPage) set.areaPage = plan.areaPage;
  if (plan.portfolio) set.portfolio = { ...(m.portfolio ?? {}), ...plan.portfolio };
  if (plan.outreach) set.outreach = { ...(m.outreach ?? {}), ...plan.outreach };
  if (plan.areaCodes) set.areaCodes = plan.areaCodes;
  if (plan.townPhrases) set.townPhrases = { ...(m.townPhrases ?? {}), ...plan.townPhrases };
  if (plan.subRegions) set.subRegions = plan.subRegions;
  if (Object.keys(set).length === 0) continue;

  // Guard each nullable column so a value that appeared between the read and
  // the write is never replaced.
  const guard = and(
    plan.phone ? isNull(markets.phone) : sql`true`,
    plan.websitePhone ? isNull(markets.websitePhone) : sql`true`,
    plan.areaSlug ? isNull(markets.areaSlug) : sql`true`,
    plan.areaPage ? isNull(markets.areaPage) : sql`true`
  );
  await db.update(markets).set(set).where(and(eq(markets.key, plan.key), guard));
  console.log(`updated ${plan.key}: ${Object.keys(set).join(", ")}`);
}
console.log("done.");
process.exit(0);
