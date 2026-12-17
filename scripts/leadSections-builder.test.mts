// Tests for the builder/corporate unlikely rules (src/lib/leadSections.ts +
// src/lib/builderBrokers.ts). Run: npx tsx scripts/leadSections-builder.test.mts
// Pure logic only — no DB. A listing needs the fields refreshLeadSections
// reads off the row; each test builds one from a normal-agent baseline.
import assert from "node:assert/strict";
import {
  builderHardCodes,
  builderSoftSignals,
  decideLeadSection,
  isBuilderExcluded,
  isLeadUnlikely,
  type LeadSectionInput,
} from "../src/lib/leadSections";
import { isBuilderBrokerName, isCorporateBrokerName, matchedBrokerEntry, normalizeBrokerName } from "../src/lib/builderBrokers";

let passed = 0;
const t = (name: string, fn: () => void) => {
  fn();
  passed++;
  console.log(`ok - ${name}`);
};

/** A normal, likable listing: house-number address, regular brokerage, scored photos. */
function listing(overrides: Partial<LeadSectionInput> = {}): LeadSectionInput {
  return {
    price: 685_000,
    homeType: "SINGLE_FAMILY",
    score: 4,
    agentId: "agent-1",
    agentName: "Jamie Normal",
    brokerName: "Premiere Property Group LLC",
    address: "1234 SW Normal St",
    listingUrl: "https://www.zillow.com/homedetails/1234-SW-Normal-St-Portland-OR-97205/123_zpid/",
    scoreReasoning: "Casual amateur interior shots with flat lighting.",
    photoCount: 24,
    isComingSoon: false,
    listedAt: new Date(),
    ...overrides,
  };
}

// ─── Broker name matching ───

t("normalizeBrokerName strips case, punctuation, and collapses spacing", () => {
  assert.equal(normalizeBrokerName("SEKISUI HOUSE PNW, INC."), "sekisui house pnw inc");
  assert.equal(normalizeBrokerName("SEKISUI HOUSE PNW, INC"), "sekisui house pnw inc");
  assert.equal(normalizeBrokerName("D.R. Horton, Inc Portland"), "d r horton inc portland");
  assert.equal(normalizeBrokerName("K. Hovnanian California Operations"), "k hovnanian california operations");
});

t("builder names match through their real-world spellings", () => {
  for (const broker of [
    "Lennar",
    "Lennar Sales Corp",
    "SEKISUI HOUSE PNW, INC.",
    "SEKISUI HOUSE PNW, INC",
    "KB Home Sales-Southern CA Inc",
    "KB HOME Sales-Northern California Inc",
    "PULTE HOMES OF CALIFORNIA, INC",
    "Pulte Homes of Oregon",
    "Taylor Morrison Services, Inc",
    "TRI Pointe Homes, Inc.",
    "Tri Pointe Homes",
    "K. Hovnanian California Operations",
    "K Hovnanian Homes",
    "Beazer Homes",
    "Beazer Realty Los Angeles Inc",
    "D.R. Horton",
    "D R Horton America's Builder",
    "Toll Brothers Real Estate Inc",
    "Meritage Homes of California",
    "Risewell Homes",
    "Hayden Homes, Inc.",
    "Stone Bridge Homes", // spaced spelling of the Stonebridge entry
  ]) {
    assert.equal(isBuilderBrokerName(broker), true, broker);
  }
});

t("generic builder fingerprints still match (sales arms, construction, communities)", () => {
  for (const broker of ["Aho Construction", "Trumark Construction Services Inc", "Tim Lewis Communities", "Western View Homes LLC", "New Home Star Oregon, LLC"]) {
    assert.equal(isBuilderBrokerName(broker), true, broker);
  }
});

t("normal brokerages never match, including the Mountain West trap", () => {
  for (const broker of [
    "Coldwell Banker Mountain West",
    "Premiere Property Group LLC",
    "eXp Realty, LLC",
    "Taylor & Taylor Realty Company",
    "John L. Scott Real Estate",
    "Legacy Real Estate", // "Legacy Homes" is the builder entry; this is not it
    "Stone Bridge Realty, Inc", // the homes entry must not catch the realty
  ]) {
    assert.equal(isBuilderBrokerName(broker), false, broker);
  }
});

t("corporate brokers: Opendoor and Redfin, every spelling", () => {
  for (const broker of ["Opendoor Brokerage LLC", "OPENDOOR BROKERAGE INC.", "Opendoor Brokerage Inc", "Redfin", "Redfin Corporation", "REDFIN"]) {
    assert.equal(isCorporateBrokerName(broker), true, broker);
    assert.equal(isBuilderBrokerName(broker), false, broker);
  }
});

t("matchedBrokerEntry returns the normalized entry that fired", () => {
  assert.equal(matchedBrokerEntry("PULTE HOMES OF CALIFORNIA, INC", ["Pulte"]), "pulte");
  assert.equal(matchedBrokerEntry("Premiere Property Group", ["Pulte"]), null);
  assert.equal(matchedBrokerEntry(null, ["Pulte"]), null);
  assert.equal(matchedBrokerEntry("Pulte", []), null);
});

t("an explicit (edited) name list replaces the defaults, fingerprint aside", () => {
  // Lukas removed Pulte from the table: the name no longer hard-matches,
  // but a "Pulte Homes, Inc." brokerage would still trip the fingerprint.
  assert.equal(isBuilderBrokerName("Pulte", []), false);
  assert.equal(isBuilderBrokerName("Pulte Homes, Inc.", []), true);
  assert.equal(isBuilderBrokerName("New Builder Co", ["New Builder Co"]), true);
});

// ─── Hard rules ───

t("community URL is a hard exclude", () => {
  const l = listing({ listingUrl: "https://www.zillow.com/community/laurel-woods/461272337_zpid/" });
  assert.deepEqual(builderHardCodes(l), ["community_url"]);
  assert.equal(isBuilderExcluded(l), true);
  assert.equal(decideLeadSection(l).reason, "community_url");
});

t("Plan address is a hard exclude — word-boundary, so Plantation/Plano are safe", () => {
  assert.equal(isBuilderExcluded(listing({ address: "The 1609 Plan, Laurel Woods" })), true);
  assert.equal(isBuilderExcluded(listing({ address: "Plan 1738 Plan, Highland at The Grove" })), true);
  assert.equal(isBuilderExcluded(listing({ address: "2503 Plan, Bridgefield at Placer One" })), true);
  assert.equal(isBuilderExcluded(listing({ address: "1234 Plantation Dr" })), false);
  assert.equal(isBuilderExcluded(listing({ address: "999 Plano St" })), false);
});

t("builder and corporate brokers are hard excludes with the entry named", () => {
  assert.deepEqual(builderHardCodes(listing({ brokerName: "Beazer Homes" })), ["builder_broker:beazer"]);
  assert.deepEqual(builderHardCodes(listing({ brokerName: "Opendoor Brokerage LLC" })), ["corporate_broker:opendoor"]);
  assert.deepEqual(builderHardCodes(listing({ brokerName: "Aho Construction" })), ["builder_broker:fingerprint"]);
});

t("hard codes stack: community + plan + builder all logged", () => {
  const l = listing({
    address: "Burgundy TU Plan, The Residences at The Vineyard",
    brokerName: "Risewell Homes",
    listingUrl: "https://www.zillow.com/community/residences-at-vineyard/466218741_zpid/",
  });
  assert.deepEqual(builderHardCodes(l), ["community_url", "plan_address", "builder_broker:risewell"]);
});

// ─── Soft signals ───

t("a single soft signal never excludes (price alone, rendering alone)", () => {
  assert.deepEqual(builderSoftSignals(listing({ price: 709_990 })), ["price_990_999"]);
  assert.equal(isBuilderExcluded(listing({ price: 709_990 })), false);
  assert.deepEqual(builderSoftSignals(listing({ scoreReasoning: "Listing features architectural renderings." })), ["rendering"]);
  assert.equal(isBuilderExcluded(listing({ scoreReasoning: "Listing features architectural renderings." })), false);
});

t("two soft signals exclude: rendering + $…999 pricing", () => {
  const l = listing({ price: 619_999, scoreReasoning: "These are clearly digital 3D architectural renders rather than real photography." });
  assert.deepEqual(builderSoftSignals(l), ["rendering", "price_990_999"]);
  assert.equal(isBuilderExcluded(l), true);
  assert.match(decideLeadSection(l).reason ?? "", /soft_builder:rendering\+price_990_999/);
});

t("Rogue River trap: few photos + coming soon alone does NOT exclude", () => {
  // 16757 SW Rogue River Ter: photo_count stuck at 1, coming soon — a real
  // agent's listing whose photo snapshot went stale. One soft signal only.
  const l = listing({
    address: "16757 SW Rogue River Ter",
    brokerName: "eXp Realty, LLC",
    price: 690_000,
    photoCount: 1,
    isComingSoon: true,
    scoreReasoning: null,
    score: null,
  });
  assert.deepEqual(builderSoftSignals(l), ["few_photos_coming_soon"]);
  assert.equal(isLeadUnlikely(l), false);
  assert.equal(decideLeadSection(l).section, "photo"); // unscored + fresh + coming soon still routes as a photo lead
});

t("few photos + coming soon + builder pricing does NOT exclude (two weak signals)", () => {
  // The audit replay found exactly this pair on normal-brokerage listings
  // (a $1,999,999 Lake Oswego coming-soon with a stale 1-photo snapshot)
  // and on no identifiable builder, so two weaks never anchor an exclusion.
  const l = listing({ photoCount: 2, isComingSoon: true, price: 499_990 });
  assert.deepEqual(builderSoftSignals(l), ["price_990_999", "few_photos_coming_soon"]);
  assert.equal(isBuilderExcluded(l), false);
  // ...but a weak signal alongside a strong one still excludes.
  const withRendering = listing({
    photoCount: 2,
    isComingSoon: true,
    price: 499_990,
    scoreReasoning: "Listing features architectural renderings instead of photos.",
  });
  assert.equal(isBuilderExcluded(withRendering), true);
});

t("no-house-number and address keywords are soft signals", () => {
  assert.deepEqual(builderSoftSignals(listing({ address: "Lot 7 / Quinn C Plan, Sky Terrace" })), [
    "no_house_number",
    "address_keyword",
  ]);
  assert.equal(isBuilderExcluded(listing({ address: "Lot 7 / Quinn C Plan, Sky Terrace" })), true); // also plan_address hard
  assert.deepEqual(builderSoftSignals(listing({ address: "1234 Collection Way" })), ["address_keyword"]);
  assert.deepEqual(builderSoftSignals(listing({ address: "1234 Phase 2 Way" })), ["address_keyword"]);
});

t("unknown address fires neither address signal", () => {
  assert.deepEqual(builderSoftSignals(listing({ address: null })), []);
  assert.deepEqual(builderSoftSignals(listing({ address: "   " })), []);
});

t("agent volume counts only under a builder-ish broker", () => {
  // 44 listings under Pulte — but Pulte is a hard broker match anyway; the
  // volume signal is the second layer if the name is ever removed.
  const builderRep = listing({ brokerName: "Pulte Homes of Oregon", agentListingCount60d: 44, price: 549_990 });
  assert.ok(builderSoftSignals(builderRep).includes("agent_volume_builder_broker"));
  // 17 listings at a normal brokerage (the Megan Talalemotu shape): volume
  // alone must not count, and volume + price is still only one signal.
  const busyAgent = listing({ brokerName: "John L. Scott", agentListingCount60d: 17, price: 549_990 });
  assert.deepEqual(builderSoftSignals(busyAgent), ["price_990_999"]);
  assert.equal(isBuilderExcluded(busyAgent), false);
  // Below the threshold, builder broker or not, no volume signal.
  assert.ok(!builderSoftSignals(listing({ brokerName: "Pulte Homes of Oregon", agentListingCount60d: 14 })).includes("agent_volume_builder_broker"));
});

// ─── Section integration ───

t("a builder listing that would be video lands in unlikely with its reason", () => {
  const l = listing({
    brokerName: "JMC Homes",
    price: 919_990,
    score: 8,
    address: "3184 Plan, Deerfield at Placer One",
    listingUrl: "https://www.zillow.com/community/deerfield-at-placer-one/460202051_zpid/",
  });
  const d = decideLeadSection(l);
  assert.equal(d.section, "unlikely");
  assert.match(d.reason ?? "", /community_url/);
  assert.match(d.reason ?? "", /plan_address/);
  assert.match(d.reason ?? "", /builder_broker:jmc homes/);
});

t("a normal listing is untouched by the builder rules", () => {
  const d = decideLeadSection(listing());
  assert.equal(d.section, "photo"); // score 4 + fresh
  assert.equal(d.reason, null);
});

t("older unlikely reasons still log alongside builder ones", () => {
  const l = listing({ homeType: "LOT", price: 150_000, brokerName: "Beazer Homes" });
  const d = decideLeadSection(l);
  assert.equal(d.section, "unlikely");
  assert.match(d.reason ?? "", /lot/);
  assert.match(d.reason ?? "", /builder_broker:beazer/);
});

console.log(`\n${passed} tests passed`);
