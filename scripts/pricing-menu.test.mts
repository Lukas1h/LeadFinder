// Tests for the package system (src/lib/pricingMenu.ts, src/lib/bookingMenu.ts) against
// the 2026-12-29 spec, using the exact market data that goes in the db
// (scripts/lib/packageSystem.ts). Run: npx tsx scripts/pricing-menu.test.mts
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { resolveMarketPortfolioPrices } from "../src/lib/portfolioPrices";
import { cleanPricingMenu, headlinePrice, priceMenuText, quoteServices, resolveMenu, servicePrice, videoPackagePrice } from "../src/lib/pricingMenu";
import {
  addOnPriceFor,
  addOnRows,
  addOnsForPackage,
  bestQuote,
  bookingToMenuService,
  buildBookingMenu,
  emptyPick,
  flyerTiers,
  normalizeAddOnKey,
  normalizePick,
  packageChecklist,
  packagePick,
  packageStrip,
  pickFromBooking,
  postBookingAddOns,
  quoteBooking,
  switchNote,
  togglePick,
  upsellFor,
  type BookingAddOnKey,
  type BookingService,
} from "../src/lib/bookingMenu";
import { pricingOverview } from "../src/lib/pricingOverview";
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

const CA_MARKETS = ["sacramento", "inland_empire"];

function validateMarket(key: string): string[] {
  const problems: string[] = [];
  const m = MARKET_PRICING[key];
  const prices = resolveMarketPortfolioPrices(STANDARD_PRICES, m.prices);
  const menu = cleanPricingMenu(m.menu);
  const resolved = resolveMenu(prices, menu);
  if (!resolved) return [`${key}: no resolved menu`];
  for (const p of resolved.packages) {
    if (p.price >= p.partsTotal) problems.push(`${p.key}: $${p.price} is not less than its parts $${p.partsTotal}`);
    const q = quoteServices(prices, menu, p.includes);
    if (!q || q.packageKey !== p.key) problems.push(`${p.key}: not reachable (exact includes bill ${q?.packageKey ?? "nothing"} $${q?.total ?? 0})`);
  }
  if (prices.showcase > 0 && prices.showcase <= prices.zillow3d + prices.floorPlans) {
    problems.push(`showcase: $${prices.showcase} must be more than zillow3d + floor plan ($${prices.zillow3d + prices.floorPlans})`);
  }
  if (menu?.autoSwitch === true) {
    const booking = buildBookingMenu({ area: key, marketKey: key, prices, menu });
    const checklist = packageChecklist(booking);
    const others = checklist.filter((s) => s !== "photos");
    for (let mask = 0; mask < 1 << others.length; mask++) {
      const picked: BookingService[] = ["photos", ...others.filter((_, i) => mask & (1 << i))];
      const pick = { ...emptyPick(booking), services: picked };
      const quote = bestQuote(booking, pick);
      let brute = picked.reduce((total, s) => total + servicePrice(prices, bookingToMenuService(s)), 0);
      for (const pkg of booking.packages) {
        let total = pkg.price;
        for (const s of picked) if (!pkg.includes.includes(s)) total += addOnPriceFor(booking, pkg.key, s as BookingAddOnKey);
        brute = Math.min(brute, total);
      }
      if (quote.total !== brute) problems.push(`${picked.join(" + ")}: bestQuote bills $${quote.total}, brute force $${brute}`);
      for (const s of picked) {
        if (s === "photos") continue;
        const removed = { ...pick, services: picked.filter((x) => x !== s) };
        const removedQuote = bestQuote(booking, removed);
        if (removedQuote.total > quote.total) problems.push(`${picked.join(" + ")}: removing ${s} raises $${quote.total} to $${removedQuote.total}`);
      }
    }
  }
  return problems;
}

t("ladders per market (spec rungs, prices, hidden rungs)", () => {
  assert.deepEqual(ladder("local"), ["Photos $300", "Social Package $379", "Launch Package $399", "Signature $650"]);
  assert.deepEqual(ladder("regional"), ladder("local"));
  assert.deepEqual(ladder("portland"), ["Photos $299", "Listing Kit $399", "Complete Kit $424", "Signature $849"]);
  assert.deepEqual(ladder("sacramento"), ["Photos $249", "Listing Kit $299", "Complete Kit $379"]);
  assert.deepEqual(ladder("inland_empire"), ladder("sacramento"));
  assert.deepEqual(ladder("central_coast"), ["Photos $299", "Listing Kit $399", "Complete Kit $424"]);
});

t("Social Package in Local and Regional: $379, photos + floor plan + listing reel, no drone", () => {
  for (const key of ["local", "regional"]) {
    const s = market(key).booking.packages.find((p) => p.key === "social")!;
    assert.equal(s.price, 379, key);
    assert.deepEqual(s.includes, ["photos", "floorPlan", "reel"], key);
  }
});

t("featured: Launch in Local and Regional, Listing Kit in California and Oregon", () => {
  for (const key of ["local", "regional"]) assert.equal(resolveMenu(market(key).prices, market(key).menu)!.featured!.name, "Launch Package", key);
  for (const key of [...CA_MARKETS, "portland", "central_coast"]) assert.equal(resolveMenu(market(key).prices, market(key).menu)!.featured!.name, "Listing Kit", key);
});

t("{{packagePrice}} quotes the cheap entry package, not the featured one", () => {
  const quotes = Object.fromEntries(Object.keys(MARKET_PRICING).map((key) => [key, headlinePrice(market(key).prices, market(key).menu)]));
  assert.deepEqual(quotes, { local: 399, regional: 399, portland: 399, sacramento: 299, inland_empire: 299, central_coast: 399 });
});

t("Complete Kit replaces Launch + reel / Social + drone in Sacramento and SoCal ($379)", () => {
  for (const key of CA_MARKETS) {
    const b = market(key).booking;
    const ck = b.packages.find((p) => p.key === "complete-kit")!;
    assert.equal(ck.price, 379, key);
    assert.deepEqual(ck.includes, ["photos", "drone", "floorPlan", "reel"], key);
    for (const old of ["photos-drone", "listing", "social"]) assert.equal(b.packages.find((p) => p.key === old), undefined, `${key} ${old}`);
  }
});

t("add-ons per market", () => {
  assert.deepEqual(addOnPrices("local"), { socialKit: 0, drone: 100, floorPlan: 50, tour3d: 50, reel: 99, video: 400, twilight: 25, staging: 25, flyers: 99 });
  assert.deepEqual(addOnPrices("portland"), { socialKit: 0, flyers: 99, floorPlan: 25, twilight: 25, staging: 25, reel: 95, drone: 95, tour3d: 49, socialWalkthrough: 249, video: 495 });
  assert.deepEqual(addOnPrices("central_coast"), { socialKit: 0, flyers: 99, floorPlan: 25, twilight: 25, staging: 25, reel: 95, drone: 95, tour3d: 49 });
  for (const key of CA_MARKETS)
    assert.deepEqual(addOnPrices(key), { socialKit: 0, flyers: 99, floorPlan: 25, twilight: 25, staging: 25, reel: 95, drone: 95, tour3d: 49 }, key);
});

t("California add-on order, emphasis, per-image flags and quoted package", () => {
  for (const key of CA_MARKETS) {
    const { prices, menu, booking: b } = market(key);
    assert.equal(b.autoSwitch, true, key);
    assert.deepEqual(
      b.addOns.map((a) => a.key),
      ["socialKit", "flyers", "floorPlan", "twilight", "staging", "reel", "drone", "tour3d"],
      key
    );
    assert.deepEqual(b.addOns.map((a) => a.price), [0, 99, 25, 25, 25, 95, 95, 49], key);
    assert.deepEqual(b.addOns.filter((a) => a.popular).map((a) => a.key), ["flyers"], key);
    assert.deepEqual(b.addOns.filter((a) => a.group === "more").map((a) => a.key), ["drone", "tour3d"], key);
    assert.deepEqual(b.addOns.filter((a) => a.perImage).map((a) => a.key), ["twilight", "staging"], key);
    assert.equal(b.addOns.find((a) => a.key === "twilight")!.name, "Virtual twilight", key);
    assert.deepEqual(packageChecklist(b), ["photos", "floorPlan", "reel", "drone"], key);
    assert.equal(prices.showcase, 149, key);
    assert.ok(!("showcase" in b.prices), `${key}: showcase never reaches the page`);
    const r = resolveMenu(prices, menu)!;
    assert.equal(r.autoSwitch, true, key);
    assert.equal(r.quoted?.key, "listing-kit", key);
    assert.equal(headlinePrice(prices, menu), 299, key);
  }
});

t("Oregon add-on order, emphasis, per-image flags and quoted package", () => {
  for (const key of ["portland", "central_coast"]) {
    const { prices, menu, booking: b } = market(key);
    const extraKeys = key === "portland" ? ["socialWalkthrough", "video"] : [];
    const extraPrices = key === "portland" ? [249, 495] : [];
    assert.equal(b.autoSwitch, true, key);
    assert.deepEqual(
      b.addOns.map((a) => a.key),
      ["socialKit", "flyers", "floorPlan", "twilight", "staging", "reel", "drone", "tour3d", ...extraKeys],
      key
    );
    assert.deepEqual(b.addOns.map((a) => a.price), [0, 99, 25, 25, 25, 95, 95, 49, ...extraPrices], key);
    assert.deepEqual(b.addOns.filter((a) => a.popular).map((a) => a.key), ["flyers"], key);
    assert.deepEqual(b.addOns.filter((a) => a.group === "more").map((a) => a.key), ["tour3d", ...extraKeys], key);
    assert.deepEqual(b.addOns.filter((a) => a.perImage).map((a) => a.key), ["twilight", "staging"], key);
    assert.equal(b.addOns.find((a) => a.key === "twilight")!.name, "Virtual twilight", key);
    assert.deepEqual(
      packageChecklist(b),
      key === "portland" ? ["photos", "floorPlan", "reel", "drone", "video"] : ["photos", "floorPlan", "reel", "drone"],
      key
    );
    assert.equal(prices.showcase, 149, key);
    assert.ok(!("showcase" in b.prices), `${key}: showcase never reaches the page`);
    const r = resolveMenu(prices, menu)!;
    assert.equal(r.autoSwitch, true, key);
    assert.equal(r.quoted?.key, "listing-kit", key);
    assert.equal(r.featured?.key, "listing-kit", key);
    assert.equal(headlinePrice(prices, menu), 399, key);
  }
});

t("Oregon kits: Listing Kit and Complete Kit in both markets, Signature only in Portland", () => {
  for (const key of ["portland", "central_coast"]) {
    const b = market(key).booking;
    const lk = b.packages.find((p) => p.key === "listing-kit")!;
    assert.equal(lk.price, 399, key);
    assert.deepEqual(lk.includes, ["photos", "drone", "reel"], key);
    assert.equal(lk.featured, true, key);
    const ck = b.packages.find((p) => p.key === "complete-kit")!;
    assert.equal(ck.price, 424, key);
    assert.deepEqual(ck.includes, ["photos", "drone", "floorPlan", "reel"], key);
    for (const old of ["social", "listing", "photos-drone", "showcase"]) assert.equal(b.packages.find((p) => p.key === old), undefined, `${key} ${old}`);
  }
  const sig = market("portland").booking.packages.find((p) => p.key === "signature")!;
  assert.equal(sig.price, 849);
  assert.deepEqual(sig.includes, ["photos", "drone", "floorPlan", "video"]);
  assert.equal(market("central_coast").booking.packages.find((p) => p.key === "signature"), undefined);
});

t("California quoted falls back to featured Listing Kit if the quoted flag is dropped", () => {
  for (const key of CA_MARKETS) {
    const { prices, menu } = market(key);
    assert.equal(resolveMenu(prices, menu)?.quoted?.key, "listing-kit", key);
    const packages = menu!.packages.map((p) => {
      const copy = { ...p };
      delete copy.quoted;
      return copy;
    });
    const noQuoted = cleanPricingMenu({ ...menu, packages });
    assert.equal(resolveMenu(prices, noQuoted)?.quoted?.key, "listing-kit", key);
  }
});

t("cleanPricingMenu keeps config fields, drops invalid ones, and old menus stay unchanged", () => {
  assert.deepEqual(cleanPricingMenu({ packages: [], notes: [" Hi "] }), { packages: [], notes: ["Hi"] });
  assert.equal(cleanPricingMenu({ packages: [], notes: [] }), null);
  assert.equal(cleanPricingMenu({ packages: [], notes: [], autoSwitch: false }), null);
  assert.deepEqual(cleanPricingMenu({ packages: [], notes: [], autoSwitch: true }), { packages: [], notes: [], autoSwitch: true });
  assert.deepEqual(
    cleanPricingMenu({
      packages: [],
      notes: [],
      autoSwitch: true,
      addOnOrder: ["flyers", "nope", "drone", "flyers"],
      emphasis: { flyers: "push", drone: "quiet", nope: "push", reel: "bogus", zillow3d: "push" },
    }),
    { packages: [], notes: [], autoSwitch: true, addOnOrder: ["flyers", "drone"], emphasis: { flyers: "push", drone: "quiet" } }
  );
  assert.equal(cleanPricingMenu({ packages: [], notes: [], addOnOrder: [] }), null);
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

t("drone on the Social Package is +$99; autoSwitch markets price drone at $95 à la carte; not offered when included", () => {
  for (const key of ["local", "regional"]) assert.equal(addOnPriceFor(market(key).booking, "social", "drone"), 99, key);
  for (const key of [...CA_MARKETS, "portland", "central_coast"]) assert.equal(addOnPriceFor(market(key).booking, "photos", "drone"), 95, key);
  for (const key of ["portland", "central_coast"]) {
    const b = market(key).booking;
    assert.ok(!addOnsForPackage(b, "listing-kit").some((a) => a.key === "drone" || a.key === "reel"));
    assert.ok(!addOnsForPackage(b, "complete-kit").some((a) => a.key === "drone" || a.key === "floorPlan" || a.key === "reel"));
  }
  const q = quoteBooking(market("local").booking, "social", ["drone", "socialKit"]);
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

t("Zillow 3D $49 in California and Oregon / +$50 in Local and Regional; twilight and staging $25 in every market", () => {
  const z3d49 = [...CA_MARKETS, "portland", "central_coast"];
  for (const key of Object.keys(MARKET_PRICING)) {
    const b = market(key).booking;
    assert.equal(addOnPriceFor(b, "photos", "tour3d"), z3d49.includes(key) ? 49 : 50, key);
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
  // Photos + drone + floor plan in Portland ($419) → Complete Kit adds the reel for $5.
  const u = upsellFor(market("portland").booking, "photos", ["drone", "floorPlan"]);
  assert.deepEqual([u?.packageKey, u?.extra], ["complete-kit", 5]);
});

t("post-booking add-ons: old socialVideo key reads as the listing reel", () => {
  assert.equal(normalizeAddOnKey("socialVideo"), "reel");
  const left = postBookingAddOns(market("local").booking, { services: ["photos"], addOns: ["socialVideo"] }, true);
  assert.deepEqual(left.map((a) => a.key), ["socialKit", "twilight", "staging", "flyers"]);
});

t("quoteServices (Lukas's form) still finds the cheapest package", () => {
  const { prices, menu } = market("portland");
  const q = quoteServices(prices, menu, ["photos", "drone", "reel"])!;
  assert.equal(q.packageKey, "listing-kit");
  assert.equal(q.total, 399);
  const alaCarte = quoteServices(prices, menu, ["photos", "drone", "floorPlan"])!;
  assert.equal(alaCarte.packageKey, null);
  assert.equal(alaCarte.total, 419);
});

t("{{priceMenu}} and {{bundlePrice}} come from the same ladder", () => {
  const { prices, menu } = market("sacramento");
  const text = priceMenuText(prices, menu);
  assert.match(text, /- Photos: \$249/);
  assert.match(text, /- Listing Kit: \$299 \(photos, floor plan, listing reel\)/);
  assert.match(text, /- Complete Kit: \$379 \(photos, drone, floor plan, listing reel\)/);
  assert.match(text, /free social kit: 7 posts, 3 stories, captions written/);
  assert.doesNotMatch(text, /\$259|\$329|\$650|walkthrough film/);
  assert.match(
    text,
    /Add-ons: printed flyers from \$99 for 100, floor plan \+\$25, virtual twilight \+\$25 per image, virtual staging \+\$25 per image, listing reel \+\$95, drone \+\$95, Zillow 3D tour \+\$49\./
  );
  assert.equal(text.match(/printed flyers/g)?.length, 1);
  assert.equal(videoPackagePrice(prices, menu), 0);
  assert.equal(videoPackagePrice(market("local").prices, market("local").menu), 650);
});

t("Local and Regional booking menus are byte-identical to the pre-change snapshot", () => {
  const snapshot = JSON.parse(readFileSync(new URL("./fixtures/booking-menus-2026-12-29.json", import.meta.url), "utf8")) as Record<string, unknown>;
  for (const key of ["local", "regional"]) {
    const booking = market(key).booking;
    assert.equal(JSON.stringify(booking), JSON.stringify(snapshot[key]), key);
    assert.equal(market(key).prices.showcase, 0, key);
  }
});

t("California derived pricing: all 8 service combinations", () => {
  const expected: { services: BookingAddOnKey[]; key: string; name: string; total: number; savings: number }[] = [
    { services: [], key: "photos", name: "Photos", total: 249, savings: 0 },
    { services: ["floorPlan"], key: "photos", name: "Photos + floor plan", total: 274, savings: 0 },
    { services: ["reel"], key: "listing-kit", name: "Listing Kit", total: 299, savings: 70 },
    { services: ["drone"], key: "photos", name: "Photos + drone", total: 344, savings: 0 },
    { services: ["floorPlan", "reel"], key: "listing-kit", name: "Listing Kit", total: 299, savings: 70 },
    { services: ["floorPlan", "drone"], key: "photos", name: "Photos + drone + floor plan", total: 369, savings: 0 },
    { services: ["reel", "drone"], key: "complete-kit", name: "Complete Kit", total: 379, savings: 85 },
    { services: ["floorPlan", "reel", "drone"], key: "complete-kit", name: "Complete Kit", total: 379, savings: 85 },
  ];
  for (const key of CA_MARKETS) {
    const b = market(key).booking;
    for (const row of expected) {
      let pick = emptyPick(b);
      for (const s of row.services) pick = togglePick(pick, s, true);
      const q = bestQuote(b, pick);
      const label = `${key} ${row.services.join("+") || "photos"}`;
      assert.equal(q.packageKey, row.key, label);
      assert.equal(q.packageName, row.name, label);
      assert.equal(q.total, row.total, label);
      assert.equal(q.savings, row.savings, label);
    }
  }
});

t("Oregon derived pricing: all 8 service combinations, plus Portland's film upgrades", () => {
  const expected: { services: BookingAddOnKey[]; key: string; total: number }[] = [
    { services: [], key: "photos", total: 299 },
    { services: ["floorPlan"], key: "photos", total: 324 },
    { services: ["reel"], key: "photos", total: 394 },
    { services: ["drone"], key: "photos", total: 394 },
    { services: ["floorPlan", "reel"], key: "photos", total: 419 },
    { services: ["floorPlan", "drone"], key: "photos", total: 419 },
    { services: ["reel", "drone"], key: "listing-kit", total: 399 },
    { services: ["floorPlan", "reel", "drone"], key: "complete-kit", total: 424 },
  ];
  for (const key of ["portland", "central_coast"]) {
    const b = market(key).booking;
    for (const row of expected) {
      let pick = emptyPick(b);
      for (const s of row.services) pick = togglePick(pick, s, true);
      const q = bestQuote(b, pick);
      const label = `${key} ${row.services.join("+") || "photos"}`;
      assert.equal(q.packageKey, row.key, label);
      assert.equal(q.total, row.total, label);
    }
  }
  const portlandExtras: { services: BookingAddOnKey[]; key: string; total: number }[] = [
    { services: ["drone", "video"], key: "signature", total: 849 },
    { services: ["drone", "floorPlan", "video"], key: "signature", total: 849 },
    { services: ["floorPlan", "reel", "drone", "video"], key: "complete-kit", total: 919 },
  ];
  const b = market("portland").booking;
  for (const row of portlandExtras) {
    let pick = emptyPick(b);
    for (const s of row.services) pick = togglePick(pick, s, true);
    const q = bestQuote(b, pick);
    const label = `portland ${row.services.join("+")}`;
    assert.equal(q.packageKey, row.key, label);
    assert.equal(q.total, row.total, label);
  }
});

t("California removals: re-derive, or lock when dropping wouldn't lower the price", () => {
  for (const key of CA_MARKETS) {
    const b = market(key).booking;
    const photos = emptyPick(b);
    const lk = packagePick(b, photos, "listing-kit");
    const ck = packagePick(b, photos, "complete-kit");
    const lkMinusReel = bestQuote(b, togglePick(lk, "reel", false));
    assert.deepEqual([lkMinusReel.packageKey, lkMinusReel.packageName, lkMinusReel.total], ["photos", "Photos + floor plan", 274], key);
    const lkMinusFloor = bestQuote(b, togglePick(lk, "floorPlan", false));
    assert.deepEqual([lkMinusFloor.packageKey, lkMinusFloor.total], ["listing-kit", 299], key);
    assert.equal(addOnRows(b, lk).find((r) => r.key === "floorPlan")?.locked, true, key);
    const ckMinusDrone = bestQuote(b, togglePick(ck, "drone", false));
    assert.deepEqual([ckMinusDrone.packageKey, ckMinusDrone.total], ["listing-kit", 299], key);
    const ckMinusReel = bestQuote(b, togglePick(ck, "reel", false));
    assert.deepEqual([ckMinusReel.packageKey, ckMinusReel.packageName, ckMinusReel.total], ["photos", "Photos + drone + floor plan", 369], key);
    const ckMinusFloor = bestQuote(b, togglePick(ck, "floorPlan", false));
    assert.deepEqual([ckMinusFloor.packageKey, ckMinusFloor.total], ["complete-kit", 379], key);
    assert.equal(addOnRows(b, ck).find((r) => r.key === "floorPlan")?.locked, true, key);
  }
});

t("California add-on rows: fixed order, deltas, switches and completion", () => {
  for (const key of CA_MARKETS) {
    const b = market(key).booking;
    const photos = emptyPick(b);
    const photosFp = togglePick(photos, "floorPlan", true);
    const lk = packagePick(b, photos, "listing-kit");
    const photosDrone = togglePick(photos, "drone", true);
    const photosFpDrone = togglePick(photosFp, "drone", true);
    const row = (pick: ReturnType<typeof emptyPick>, addOnKey: BookingAddOnKey) => addOnRows(b, pick).find((r) => r.key === addOnKey)!;
    const keys = (pick: ReturnType<typeof emptyPick>) => addOnRows(b, pick).map((r) => r.key);
    const allKeys = b.addOns.filter((a) => a.key !== "socialKit").map((a) => a.key);
    assert.deepEqual(keys(photos), allKeys, key);
    assert.deepEqual(keys(lk), allKeys, key);
    const photosReel = row(photos, "reel");
    assert.deepEqual([photosReel.delta, photosReel.switchesTo, photosReel.completes], [50, "Listing Kit", false], key);
    assert.deepEqual(photosReel.adds, ["floor plan"], key);
    const fpReel = row(photosFp, "reel");
    assert.deepEqual([fpReel.delta, fpReel.switchesTo, fpReel.completes], [25, "Listing Kit", true], key);
    const lkDrone = row(lk, "drone");
    assert.deepEqual([lkDrone.delta, lkDrone.switchesTo, lkDrone.completes], [80, "Complete Kit", true], key);
    const droneReel = row(photosDrone, "reel");
    assert.deepEqual([droneReel.delta, droneReel.switchesTo, droneReel.completes], [35, "Complete Kit", false], key);
    assert.deepEqual(droneReel.adds, ["floor plan"], key);
    const allReel = row(photosFpDrone, "reel");
    assert.deepEqual([allReel.delta, allReel.switchesTo, allReel.completes], [10, "Complete Kit", true], key);
  }
});

t("California switch notes", () => {
  for (const key of CA_MARKETS) {
    const b = market(key).booking;
    const photos = normalizePick(b, emptyPick(b));
    const photosFp = normalizePick(b, togglePick(photos, "floorPlan", true));
    const photosDrone = normalizePick(b, togglePick(photos, "drone", true));
    const lk = packagePick(b, photos, "listing-kit");
    const ck = packagePick(b, photos, "complete-kit");
    const note = (before: typeof photos, addOnKey: BookingAddOnKey, on: boolean) => switchNote(b, before, togglePick(before, addOnKey, on));
    assert.equal(note(photos, "reel", true), "Switched to Listing Kit: floor plan included, $45 less.", key);
    assert.equal(note(photosFp, "reel", true), "Switched to Listing Kit: same items, $70 less.", key);
    assert.equal(note(photosDrone, "reel", true), "Switched to Complete Kit: floor plan included, $60 less.", key);
    assert.equal(note(lk, "reel", false), "Switched to Photos + floor plan, $25 less.", key);
    assert.equal(note(ck, "drone", false), "Switched to Listing Kit, $80 less.", key);
    assert.equal(note(ck, "reel", false), "Switched to Photos + drone + floor plan, $10 less.", key);
    assert.equal(note(lk, "floorPlan", false), null, key);
    assert.equal(note(ck, "floorPlan", false), null, key);
  }
});

t("California extras: twilight and staging per image, flyers runs", () => {
  for (const key of CA_MARKETS) {
    const b = market(key).booking;
    const q = bestQuote(b, { ...emptyPick(b), twilight: 3, staging: 2, flyers: 250 });
    assert.deepEqual(
      q.lines,
      [
        { description: "Interior + exterior photos", amount: 249 },
        { description: "Virtual twilight (3 images)", amount: 75 },
        { description: "Virtual staging (2 images)", amount: 50 },
        { description: "Printed flyers (250)", amount: 174 },
      ],
      key
    );
    assert.equal(q.total, 548, key);
    assert.deepEqual(q.included.map((i) => i.name), ["Social kit"], key);
    const one = bestQuote(b, { ...emptyPick(b), twilight: 1 });
    assert.deepEqual(one.lines.at(-1), { description: "Virtual twilight (1 image)", amount: 25 }, key);
    const clamped = bestQuote(b, { ...emptyPick(b), twilight: 9, staging: 9, flyers: 999 });
    assert.deepEqual(clamped.lines.slice(1), [
      { description: "Virtual twilight (5 images)", amount: 125 },
      { description: "Virtual staging (5 images)", amount: 125 },
      { description: "Printed flyers (100)", amount: 99 },
    ], key);
  }
});

t("pickFromBooking maps old package keys and reads add-ons and counts", () => {
  for (const key of CA_MARKETS) {
    const b = market(key).booking;
    assert.deepEqual(pickFromBooking(b, "photos-drone", [], {}).services, ["photos", "drone"], key);
    assert.deepEqual(pickFromBooking(b, "listing", [], {}).services, ["photos", "drone", "floorPlan"], key);
    assert.deepEqual(pickFromBooking(b, "social", [], {}).services, ["photos", "floorPlan", "reel"], key);
    assert.deepEqual(
      pickFromBooking(b, "listing-kit", ["socialKit", "drone", "twilight", "staging", "flyers", "socialVideo"], { flyerQuantity: 200, twilight: 3, staging: 2 }),
      { services: ["photos", "drone", "floorPlan", "reel"], twilight: 3, staging: 2, flyers: 200, socialKit: true },
      key
    );
    assert.deepEqual(pickFromBooking(b, "photos", ["twilight", "staging", "flyers"], {}), { services: ["photos"], twilight: 1, staging: 1, flyers: 100, socialKit: false }, key);
    assert.deepEqual(pickFromBooking(b, null, ["socialVideo"], {}).services, ["photos", "reel"], key);
  }
});

t("Oregon legacy package keys map to the new package contents", () => {
  for (const key of ["portland", "central_coast"]) {
    const b = market(key).booking;
    assert.deepEqual(pickFromBooking(b, "listing", [], {}).services, ["photos", "drone", "floorPlan"], key);
    assert.deepEqual(pickFromBooking(b, "social", [], {}).services, ["photos", "floorPlan", "reel"], key);
    assert.deepEqual(pickFromBooking(b, "showcase", [], {}).services, ["photos", "drone", "tour3d"], key);
    assert.deepEqual(pickFromBooking(b, "photos-drone", [], {}).services, ["photos", "drone"], key);
  }
});

t("Portland and Coast booking menus are identical apart from Signature, socialWalkthrough and video", () => {
  const pdx = market("portland").booking;
  const coast = market("central_coast").booking;
  assert.deepEqual(coast.packages, pdx.packages.filter((p) => p.key !== "signature"));
  assert.deepEqual(coast.addOns, pdx.addOns.filter((a) => a.key !== "socialWalkthrough" && a.key !== "video"));
  assert.ok(pdx.packages.some((p) => p.key === "signature"));
  assert.ok(!coast.packages.some((p) => p.key === "signature"));
  for (const key of ["socialWalkthrough", "video"] as const) {
    assert.ok(pdx.addOns.some((a) => a.key === key), key);
    assert.ok(!coast.addOns.some((a) => a.key === key), key);
  }
  assert.deepEqual(coast.notes, pdx.notes);
  assert.deepEqual(coast.included, pdx.included);
  assert.equal(coast.autoSwitch, pdx.autoSwitch);
});

t("packageStrip shows the billed package and à-la-carte extras", () => {
  for (const key of CA_MARKETS) {
    const b = market(key).booking;
    const photos = emptyPick(b);
    const photosFp = togglePick(photos, "floorPlan", true);
    assert.deepEqual(packageStrip(b, bestQuote(b, photosFp)), {
      segments: [
        { key: "photos", name: "Photos", price: 249, current: true },
        { key: "listing-kit", name: "Listing Kit", price: 299, current: false },
        { key: "complete-kit", name: "Complete Kit", price: 379, current: false },
      ],
      extra: "+ floor plan",
    }, key);
    assert.equal(packageStrip(b, bestQuote(b, packagePick(b, photos, "listing-kit"))).extra, null, key);
    assert.equal(packageStrip(b, bestQuote(b, togglePick(photosFp, "drone", true))).extra, "+ drone + floor plan", key);
  }
});

t("packagePick keeps extras; normalizePick expands to the billed services", () => {
  for (const key of CA_MARKETS) {
    const b = market(key).booking;
    const withExtras = { ...emptyPick(b), twilight: 3, flyers: 200 };
    const lk = packagePick(b, withExtras, "listing-kit");
    assert.deepEqual(lk, { ...withExtras, services: ["photos", "floorPlan", "reel"] }, key);
    assert.deepEqual(normalizePick(b, togglePick(emptyPick(b), "reel", true)).services, ["photos", "floorPlan", "reel"], key);
  }
});

t("validator: California and Oregon are clean; Local and Regional unchanged", () => {
  for (const key of ["sacramento", "inland_empire", "portland", "central_coast", "local", "regional"]) {
    assert.deepEqual(validateMarket(key), [], key);
  }
});

const overviewRows = (key: string) => {
  const o = pricingOverview(market(key).booking);
  return { o, visible: o.packages.map((p) => `${p.name} $${p.price}`), more: o.morePackages.map((p) => `${p.name} $${p.price}`) };
};

t("pricingOverview (simplified 2026-12-30): at most 3 packages visible, featured always among them, the rest behind the toggle", () => {
  const expected: Record<string, { visible: string[]; more: string[]; hero: string }> = {
    local: { visible: ["Photos $300", "Social Package $379", "Launch Package $399"], more: ["Signature $650"], hero: "listing" },
    portland: { visible: ["Photos $299", "Listing Kit $399", "Complete Kit $424"], more: ["Signature $849"], hero: "listing-kit" },
    central_coast: { visible: ["Photos $299", "Listing Kit $399", "Complete Kit $424"], more: [], hero: "listing-kit" },
    sacramento: { visible: ["Photos $249", "Listing Kit $299", "Complete Kit $379"], more: [], hero: "listing-kit" },
    inland_empire: { visible: ["Photos $249", "Listing Kit $299", "Complete Kit $379"], more: [], hero: "listing-kit" },
  };
  for (const [key, e] of Object.entries(expected)) {
    const { o, visible, more } = overviewRows(key);
    assert.deepEqual(visible, e.visible, key);
    assert.deepEqual(more, e.more, key);
    assert.equal(o.hero.key, e.hero, key);
    assert.equal(o.packages.filter((p) => p.featured).length, 1, key);
  }
  assert.deepEqual(overviewRows("portland").o.packages[1].includes, ["Photos", "Listing reel", "Drone"]);
  assert.deepEqual(overviewRows("portland").o.packages[2].includes, ["Photos", "Floor plan", "Listing reel", "Drone"]);
});

t("pricingOverview add-ons: menu order, quiet last, Popular on flyers only, no showcase or social kit", () => {
  for (const key of [...CA_MARKETS, "portland", "central_coast"]) {
    const { o } = overviewRows(key);
    const keys = o.addOns.map((a) => a.key);
    // Drone is quiet ("Also available") in California, a normal add-on in Oregon.
    const loud = ["flyers", "floorPlan", "twilight", "staging", "reel", ...(CA_MARKETS.includes(key) ? [] : ["drone"])];
    assert.deepEqual(o.addOns.filter((a) => !a.quiet).map((a) => a.key), loud, key);
    assert.deepEqual(o.addOns.filter((a) => a.popular).map((a) => a.key), ["flyers"], key);
    const firstQuiet = o.addOns.findIndex((a) => a.quiet);
    assert.ok(firstQuiet > 0 && o.addOns.slice(firstQuiet).every((a) => a.quiet), key);
    assert.ok(o.addOns.find((a) => a.key === "flyers")!.priceText.startsWith("from "), key);
    assert.equal(o.addOns.find((a) => a.key === "twilight")!.priceText, "+$25 / image", key);
    assert.ok(!keys.includes("showcase" as never) && !keys.includes("socialKit"), key);
    assert.equal(o.kit.name, "Social kit", key);
    assert.deepEqual(o.notes, market(key).booking.notes, key);
  }
});

t("pricingOverview: a market with no menu has Photos as hero and one package", () => {
  const prices = resolveMarketPortfolioPrices(STANDARD_PRICES, {});
  const booking = buildBookingMenu({ area: "local", marketKey: "local", prices, menu: null });
  const overview = pricingOverview(booking);
  assert.equal(overview.hero.key, "photos");
  assert.equal(overview.packages.length, 1);
});

console.log(`\n${passed} passed`);
