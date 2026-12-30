// The package system Lukas approved on 2026-12-29 (docs/AGENT-GUIDE.md "Packages and add-ons"):
// every market's prices and packages as they go in the database. Read by
// scripts/package-system-2026-12-29.mts (writes them) and scripts/pricing-menu.test.mts
// (checks the rendered ladders against the spec). Sacramento and Southern California
// get the autoSwitch ladder (Photos → Listing Kit → Complete Kit) with add-on order
// and emphasis, and so do Portland and Coast since 2026-12-30 (Oregon contents);
// Local and Regional keep their original package shapes.
import type { PortfolioPrices } from "../../src/lib/portfolioPrices";
import type { PricingMenu } from "../../src/lib/pricingMenu";

/** pricing_templates "standard": Local's prices; the other markets override in markets.prices. */
export const STANDARD_PRICES: PortfolioPrices = {
  photo: 300,
  drone: 100,
  floorPlans: 50,
  zillow3d: 50,
  reel: 99,
  socialWalkthrough: 0,
  video: 400,
  staging: 25,
  twilight: 25,
  flyers: 99,
  flyersPer50: 25,
  showcase: 0,
};

const SIZE_NOTE = "Homes over 3,000 sq ft: +$50 per additional 1,000 sq ft.";

// featured = the "Most booked" highlight on menus and cards; quoted = the price outreach
// texts quote ({{packagePrice}}). Kept apart (2026-12-29): Social is featured in the
// subcontracted markets while texts keep quoting the cheap entry package.
const social = (featured = false) => ({ key: "social", name: "Social Package", price: 379, includes: ["photos", "floorPlan", "reel"], addOnPrices: { drone: 99 }, ...(featured ? { featured } : {}) }) as const;
const launch = (price: number, flags: { featured?: true; quoted?: true } = {}) => ({ key: "listing", name: "Launch Package", price, includes: ["photos", "drone", "floorPlan"], ...flags }) as const;
const signature = (price: number) => ({ key: "signature", name: "Signature", price, includes: ["photos", "drone", "floorPlan", "video"] }) as const;

/** Lukas's own markets (Local, and Regional, which has always priced like Local). */
const ownMenu = { packages: [launch(399, { featured: true, quoted: true }), social(), signature(650)], notes: [] };
/** Sacramento and Southern California: derived pricing (Photos → Listing Kit → Complete Kit), no video shooter yet, so no Signature or walkthrough film. */
const californiaMenu = {
  packages: [
    { key: "listing-kit", name: "Listing Kit", price: 299, includes: ["photos", "floorPlan", "reel"], featured: true, quoted: true },
    { key: "complete-kit", name: "Complete Kit", price: 379, includes: ["photos", "drone", "floorPlan", "reel"] },
  ],
  notes: [SIZE_NOTE],
  autoSwitch: true,
  addOnOrder: ["flyers", "floorPlan", "twilight", "staging", "reel", "drone", "zillow3d"],
  emphasis: { flyers: "push", drone: "quiet", zillow3d: "quiet" },
};
const californiaPrices = {
  photo: 249,
  drone: 95,
  floorPlans: 25,
  zillow3d: 49,
  reel: 95,
  twilight: 25,
  staging: 25,
  flyers: 99,
  flyersPer50: 25,
  video: 0,
  showcase: 149,
};

/**
 * Portland and Coast since 2026-12-30 (Lukas): the California system with Oregon's
 * contents. Drone sells on Oregon listings (landscape), so it's in the Listing Kit
 * and the floor plan moves to the Complete Kit; both markets identical. Lukas set
 * the Complete Kit at $449, but the floor plan add-on is $25, so Listing Kit + floor
 * plan ($424) would always undercut it under cheapest billing and the Complete Kit
 * could never be billed. $424 makes it the same as its parts (a tie bills the
 * bigger package) -- his "no package costs more than its parts" rule.
 */
const oregonKits = [
  { key: "listing-kit", name: "Listing Kit", price: 399, includes: ["photos", "drone", "reel"], featured: true, quoted: true },
  { key: "complete-kit", name: "Complete Kit", price: 424, includes: ["photos", "drone", "floorPlan", "reel"] },
];
const oregonMenu = (extra: { packages?: unknown[]; addOnOrder?: string[]; quiet?: string[] } = {}) => ({
  packages: [...oregonKits, ...(extra.packages ?? [])],
  notes: [SIZE_NOTE],
  autoSwitch: true,
  addOnOrder: ["flyers", "floorPlan", "twilight", "staging", "reel", "drone", "zillow3d", ...(extra.addOnOrder ?? [])],
  emphasis: { flyers: "push", zillow3d: "quiet", ...Object.fromEntries((extra.quiet ?? []).map((k) => [k, "quiet"])) },
});
const oregonPrices = {
  photo: 299,
  drone: 95,
  floorPlans: 25,
  zillow3d: 49,
  reel: 95,
  twilight: 25,
  staging: 25,
  flyers: 99,
  flyersPer50: 25,
  socialWalkthrough: 0,
  video: 0,
  showcase: 149,
};

export const MARKET_PRICING: Record<string, { prices: Partial<PortfolioPrices>; menu: PricingMenu }> = {
  local: { prices: {}, menu: ownMenu as unknown as PricingMenu },
  regional: { prices: {}, menu: ownMenu as unknown as PricingMenu },
  portland: {
    // Kept from before: Signature $849 (the walkthrough film, Chris's $335 video rate) and the social walkthrough $249.
    prices: { ...oregonPrices, socialWalkthrough: 249, video: 495 },
    menu: oregonMenu({ packages: [signature(849)], addOnOrder: ["socialWalkthrough", "video"], quiet: ["socialWalkthrough", "video"] }) as unknown as PricingMenu,
  },
  sacramento: { prices: californiaPrices, menu: californiaMenu as unknown as PricingMenu },
  inland_empire: { prices: californiaPrices, menu: californiaMenu as unknown as PricingMenu },
  // Signature stays hidden on the Coast (video 0: no video shooter there).
  central_coast: { prices: oregonPrices, menu: oregonMenu() as unknown as PricingMenu },
};
