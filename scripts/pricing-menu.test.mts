// Tests for src/lib/pricingMenu.ts (market packages). Run: npx tsx scripts/pricing-menu.test.mts
import assert from "node:assert/strict";
import { resolvePortfolioPrices } from "../src/lib/portfolioPrices";
import { cleanPricingMenu, headlinePrice, quoteServices, resolveMenu } from "../src/lib/pricingMenu";

let passed = 0;
const t = (name: string, fn: () => void) => {
  fn();
  passed++;
  console.log(`ok - ${name}`);
};

// Portland as set 2026-12-10.
const pdx = resolvePortfolioPrices({ photo: 299, drone: 125, floorPlans: 75, zillow3d: 150, reel: 249, video: 495, staging: 25, twilight: 25, bundle: 849 });
const pdxMenu = cleanPricingMenu({
  packages: [
    { key: "listing", name: "Listing Package", price: 399, includes: ["photos", "drone", "floorPlan"], featured: true },
    { key: "showcase", name: "Showcase", price: 499, includes: ["photos", "drone", "zillow3d"] },
    { key: "social", name: "Social", price: 599, includes: ["photos", "drone", "floorPlan", "reel"] },
    { key: "signature", name: "Signature", price: 849, includes: ["photos", "drone", "floorPlan", "video"] },
  ],
  notes: ["Homes over 3,000 sq ft: +$50 per additional 1,000 sq ft"],
});
// Coast: no video / reel / 3D.
const coast = resolvePortfolioPrices({ photo: 279, video: 0, bundle: 0 });
const coastMenu = cleanPricingMenu({
  packages: [
    { name: "Photos + Drone", price: 349, includes: ["drone"], featured: true },
    { name: "Listing Package", price: 399, includes: ["drone", "floorPlan"] },
    { name: "Film Package", price: 799, includes: ["drone", "video"] },
  ],
});

t("cleanPricingMenu: photos always in, keys slugged, empty → null, one featured", () => {
  assert.deepEqual(coastMenu!.packages[0].includes, ["photos", "drone"]);
  assert.equal(coastMenu!.packages[0].key, "photos-drone");
  assert.equal(cleanPricingMenu({ packages: [], notes: [" "] }), null);
  assert.equal(cleanPricingMenu(null), null);
  const two = cleanPricingMenu({ packages: [{ name: "A", price: 1, featured: true }, { name: "B", price: 2, featured: true }] })!;
  assert.deepEqual(two.packages.map((p) => !!p.featured), [true, false]);
  assert.equal(cleanPricingMenu({ packages: [{ name: "Zero", price: 0 }] }), null);
});

t("resolveMenu: drops packages needing an unoffered service, parts total, add-ons", () => {
  const r = resolveMenu(coast, coastMenu)!;
  assert.deepEqual(r.packages.map((p) => p.name), ["Photos + Drone", "Listing Package"]);
  assert.equal(r.featured!.name, "Photos + Drone");
  assert.equal(r.packages[0].partsTotal, 379);
  assert.deepEqual(r.addOns.map((a) => a.key), ["drone", "floorPlan", "staging", "twilight"]);
  const p = resolveMenu(pdx, pdxMenu)!;
  assert.equal(p.packages.find((x) => x.key === "showcase")!.partsTotal, 574); // 3D covers the floor plan
  assert.equal(resolveMenu(pdx, null), null);
});

t("quoteServices: packages, upgrades, à la carte", () => {
  const q = (picked: Parameters<typeof quoteServices>[2]) => quoteServices(pdx, pdxMenu, picked);
  assert.equal(q(["photos"])!.total, 299);
  assert.equal(q(["photos", "drone"])!.packageKey, "listing"); // $399 beats $424
  assert.equal(q(["photos", "drone"])!.total, 399);
  assert.equal(q(["photos", "drone", "floorPlan", "zillow3d"])!.packageKey, "showcase");
  assert.equal(q(["photos", "zillow3d"])!.total, 449);
  assert.equal(q(["video"])!.total, 495);
  assert.equal(q(["photos", "drone", "floorPlan", "video"])!.total, 849);
  assert.equal(quoteServices(coast, coastMenu, ["video"]), null); // not offered
  assert.equal(quoteServices(coast, coastMenu, ["photos", "drone"])!.total, 349);
});

t("headlinePrice: featured package, else old listingPackage", () => {
  assert.equal(headlinePrice(pdx, pdxMenu), 399);
  assert.equal(headlinePrice(pdx, null), 0);
});

console.log(`${passed} passed`);
