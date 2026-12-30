// Tests for the package system (src/lib/pricingMenu.ts, src/lib/bookingMenu.ts) against
// the 2026-12-29 spec, using the exact market data that goes in the db
// (scripts/lib/packageSystem.ts). Run: npx tsx scripts/pricing-menu.test.mts
import assert from "node:assert/strict";
import { resolveMarketPortfolioPrices } from "../src/lib/portfolioPrices";
import { cleanPricingMenu, headlinePrice, priceMenuText, quoteServices, resolveMenu, videoPackagePrice } from "../src/lib/pricingMenu";
import { addOnPriceFor, addOnsForPackage, buildBookingMenu, flyerTiers, normalizeAddOnKey, postBookingAddOns, quoteBooking, upsellFor } from "../src/lib/bookingMenu";
import { MARKET_PRICING, STANDARD_PRICES } from "./lib/packageSystem";

let passed = 0;
const t = (name: string, fn: () => void) => {
  fn();
  passed++;
  console.log(`ok - ${name}`);
};

const market = (key: string) => {
  const m = MARKET_PRICING[key];
  const prices = resolveMarketPortfolioPrices(STANDARD_PRICES, m.prices);
  const menu = cleanPricingMenu(m.menu);
  return { prices, menu, booking: buildBookingMenu({ area: key, marketKey: key, prices, menu }) };
};
const ladder = (key: string) => market(key).booking.packages.map((p) => `${p.name} $${p.price}`);
const addOnPrices = (key: string) =>
  Object.fromEntries(market(key).booking.addOns.map((a) => [a.key, a.price]));

t("ladders per market (spec rungs, prices, hidden rungs)", () => {
  assert.deepEqual(ladder("local"), ["Photos $300", "Social Package $379", "Launch Package $399", "Signature $650"]);
  assert.deepEqual(ladder("regional"), ladder("local"));
  assert.deepEqual(ladder("portland"), ["Photos $299", "Social Package $379", "Launch Package $399", "Showcase $499", "Signature $849"]);
  assert.deepEqual(ladder("sacramento"), ["Photos $259", "Photos + Drone $329", "Launch Package $379", "Social Package $379"]);
  assert.deepEqual(ladder("inland_empire"), ladder("sacramento"));
  assert.deepEqual(ladder("central_coast"), ["Photos $279", "Photos + Drone $349", "Launch Package $399", "Social Package $379"].sort((a, b) => +a.split("$")[1] - +b.split("$")[1]));
});

t("Social Package everywhere: $379, photos + floor plan + listing reel, no drone", () => {
  for (const key of Object.keys(MARKET_PRICING)) {
    const s = market(key).booking.packages.find((p) => p.key === "social")!;
    assert.equal(s.price, 379, key);
    assert.deepEqual(s.includes, ["photos", "floorPlan", "reel"], key);
  }
});

t("featured: Social in Portland / Sacramento / SoCal / Coast, Launch in Local and Regional", () => {
  for (const key of ["portland", "sacramento", "inland_empire", "central_coast"]) assert.equal(resolveMenu(market(key).prices, market(key).menu)!.featured!.name, "Social Package", key);
  for (const key of ["local", "regional"]) assert.equal(resolveMenu(market(key).prices, market(key).menu)!.featured!.name, "Launch Package", key);
});

t("{{packagePrice}} quotes the cheap entry package, not the featured one", () => {
  const quotes = Object.fromEntries(Object.keys(MARKET_PRICING).map((key) => [key, headlinePrice(market(key).prices, market(key).menu)]));
  assert.deepEqual(quotes, { local: 399, regional: 399, portland: 399, sacramento: 329, inland_empire: 329, central_coast: 349 });
});

t("Launch + listing reel = Social + drone in Sacramento and SoCal ($478)", () => {
  for (const key of ["sacramento", "inland_empire"]) {
    const b = market(key).booking;
    const launch = b.packages.find((p) => p.key === "listing")!;
    const social = b.packages.find((p) => p.key === "social")!;
    assert.equal(launch.price + addOnPriceFor(b, launch.key, "reel"), 478, key);
    assert.equal(social.price + addOnPriceFor(b, social.key, "drone"), 478, key);
  }
});

t("add-ons per market", () => {
  assert.deepEqual(addOnPrices("local"), { socialKit: 0, drone: 100, floorPlan: 50, tour3d: 50, reel: 99, video: 400, twilight: 25, staging: 25, flyers: 99 });
  assert.deepEqual(addOnPrices("portland"), { socialKit: 0, drone: 125, floorPlan: 75, tour3d: 50, reel: 99, socialWalkthrough: 249, video: 495, twilight: 25, staging: 25, flyers: 99 });
  for (const key of ["sacramento", "inland_empire", "central_coast"])
    assert.deepEqual(addOnPrices(key), { socialKit: 0, drone: 70, floorPlan: 50, tour3d: 50, reel: 99, twilight: 25, staging: 25, flyers: 99 }, key);
});

t("names: listing reel vs social walkthrough vs film", () => {
  const pdx = market("portland").booking.addOns;
  const reel = pdx.find((a) => a.key === "reel")!;
  const walk = pdx.find((a) => a.key === "socialWalkthrough")!;
  assert.equal(reel.name, "Listing reel");
  assert.match(reel.note!, /made from your listing photos/);
  assert.doesNotMatch(reel.note!, /on camera|introduc/);
  assert.equal(walk.name, "Social walkthrough");
  assert.match(walk.note!, /shot on site/);
  assert.equal(pdx.find((a) => a.key === "video")!.name, "Cinematic walkthrough film");
});

t("drone on the Social Package is +$99; elsewhere the market gap; not offered when included", () => {
  for (const key of Object.keys(MARKET_PRICING)) assert.equal(addOnPriceFor(market(key).booking, "social", "drone"), 99, key);
  assert.equal(addOnPriceFor(market("sacramento").booking, "photos", "drone"), 70);
  assert.equal(addOnPriceFor(market("portland").booking, "photos", "drone"), 125);
  assert.ok(!addOnsForPackage(market("portland").booking, "listing").some((a) => a.key === "drone" || a.key === "floorPlan"));
  assert.ok(!addOnsForPackage(market("portland").booking, "social").some((a) => a.key === "reel" || a.key === "floorPlan"));
  const q = quoteBooking(market("sacramento").booking, "social", ["drone", "socialKit"]);
  assert.equal(q.total, 379 + 99);
  assert.deepEqual(q.included.map((i) => i.name), ["Social kit"]);
});

t("social kit: free, pre-checked, uncheckable, never a priced line", () => {
  const b = market("sacramento").booking;
  const kit = b.addOns.find((a) => a.key === "socialKit")!;
  assert.equal(kit.price, 0);
  assert.ok(kit.free && kit.defaultOn);
  assert.equal(quoteBooking(b, "photos", ["socialKit"]).lines.length, 1);
  assert.deepEqual(quoteBooking(b, "photos", []).included, []);
});

t("flyers: $99 for 100, +$25 per 50", () => {
  assert.deepEqual(flyerTiers(market("local").prices), [
    { quantity: 100, price: 99 },
    { quantity: 150, price: 124 },
    { quantity: 200, price: 149 },
    { quantity: 250, price: 174 },
    { quantity: 300, price: 199 },
  ]);
  const q = quoteBooking(market("portland").booking, "photos", ["flyers"], 250);
  assert.deepEqual(q.lines.at(-1), { description: "Printed flyers (250)", amount: 174 });
});

t("Zillow 3D +$50, twilight and staging $25 in every market", () => {
  for (const key of Object.keys(MARKET_PRICING)) {
    const b = market(key).booking;
    assert.equal(addOnPriceFor(b, "photos", "tour3d"), 50, key);
    assert.equal(addOnPriceFor(b, "photos", "twilight"), 25, key);
    assert.equal(addOnPriceFor(b, "photos", "staging"), 25, key);
  }
});

t("no $0 anywhere except the social kit", () => {
  for (const key of Object.keys(MARKET_PRICING)) {
    const b = market(key).booking;
    for (const p of b.packages) assert.ok(p.price > 0, `${key} ${p.key}`);
    for (const a of b.addOns) if (a.key !== "socialKit") assert.ok(a.price > 0, `${key} ${a.key}`);
  }
});

t("upsell: only real upgrades, never +$0, Social and Launch never into each other", () => {
  for (const key of Object.keys(MARKET_PRICING)) {
    const b = market(key).booking;
    for (const p of b.packages) {
      for (const extras of [[], ["drone"], ["reel"], ["floorPlan"], ["drone", "floorPlan"], ["video"]]) {
        const u = upsellFor(b, p.key, [...extras, "socialKit"]);
        if (!u) continue;
        assert.notEqual(u.extra, 0, `${key} ${p.key}`);
        const target = b.packages.find((x) => x.key === u.packageKey)!;
        const current = quoteBooking(b, p.key, [...extras]);
        for (const s of current.services) assert.ok(target.includes.includes(s), `${key}: ${p.key}+${extras} → ${u.packageKey} drops ${s}`);
      }
      if (p.key === "social") assert.notEqual(upsellFor(b, "social", [])?.packageKey, "listing", key);
      if (p.key === "listing") assert.notEqual(upsellFor(b, "listing", [])?.packageKey, "social", key);
    }
  }
  // Photos + drone + floor plan à la carte in Portland ($499) → Launch saves $100.
  const u = upsellFor(market("portland").booking, "photos", ["drone", "floorPlan"]);
  assert.deepEqual([u?.packageKey, u?.extra], ["listing", -100]);
});

t("post-booking add-ons: old socialVideo key reads as the listing reel", () => {
  assert.equal(normalizeAddOnKey("socialVideo"), "reel");
  const left = postBookingAddOns(market("local").booking, { services: ["photos"], addOns: ["socialVideo"] }, true);
  assert.deepEqual(left.map((a) => a.key), ["socialKit", "twilight", "staging", "flyers"]);
});

t("quoteServices (Lukas's form) still finds the cheapest package", () => {
  const { prices, menu } = market("portland");
  const q = quoteServices(prices, menu, ["photos", "drone", "floorPlan"])!;
  assert.equal(q.packageKey, "listing");
  assert.equal(q.total, 399);
});

t("{{priceMenu}} and {{bundlePrice}} come from the same ladder", () => {
  const { prices, menu } = market("sacramento");
  const text = priceMenuText(prices, menu);
  assert.match(text, /- Photos: \$259/);
  assert.match(text, /- Photos \+ Drone: \$329/);
  assert.match(text, /- Launch Package: \$379/);
  assert.match(text, /- Social Package: \$379 \(photos, floor plan, listing reel\)/);
  assert.match(text, /free social kit: 7 posts, 3 stories, captions written/);
  assert.doesNotMatch(text, /\$299|\$650|walkthrough film/);
  assert.equal(videoPackagePrice(prices, menu), 0);
  assert.equal(videoPackagePrice(market("local").prices, market("local").menu), 650);
});

console.log(`\n${passed} passed`);
