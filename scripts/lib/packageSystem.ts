// The package system Lukas approved on 2026-12-29 (docs/AGENT-GUIDE.md "Packages and add-ons"):
// every market's prices and packages as they go in the database. Read by
// scripts/package-system-2026-12-29.mts (writes them) and scripts/pricing-menu.test.mts
// (checks the rendered ladders against the spec).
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
};

const SIZE_NOTE = "Homes over 3,000 sq ft: +$50 per additional 1,000 sq ft.";

const social = { key: "social", name: "Social Package", price: 379, includes: ["photos", "floorPlan", "reel"], addOnPrices: { drone: 99 } } as const;
const launch = (price: number, featured = false) => ({ key: "listing", name: "Launch Package", price, includes: ["photos", "drone", "floorPlan"], ...(featured ? { featured } : {}) }) as const;
const photosDrone = (price: number) => ({ key: "photos-drone", name: "Photos + Drone", price, includes: ["photos", "drone"], featured: true }) as const;
const signature = (price: number) => ({ key: "signature", name: "Signature", price, includes: ["photos", "drone", "floorPlan", "video"] }) as const;

/** Lukas's own markets (Local, and Regional, which has always priced like Local). */
const ownMenu = { packages: [launch(399, true), social, signature(650)], notes: [] };
/** Sacramento and Southern California: no video shooter yet, so no Signature or walkthrough film. */
const californiaMenu = { packages: [photosDrone(329), launch(359), social], notes: [SIZE_NOTE] };
const californiaPrices = { photo: 259, drone: 70, video: 0 };

export const MARKET_PRICING: Record<string, { prices: Partial<PortfolioPrices>; menu: PricingMenu }> = {
  local: { prices: {}, menu: ownMenu as unknown as PricingMenu },
  regional: { prices: {}, menu: ownMenu as unknown as PricingMenu },
  portland: {
    prices: { photo: 299, drone: 125, floorPlans: 75, socialWalkthrough: 249, video: 495 },
    menu: {
      packages: [
        launch(399, true),
        social,
        { key: "showcase", name: "Showcase", price: 499, includes: ["photos", "drone", "zillow3d"] },
        signature(849),
      ],
      notes: [SIZE_NOTE],
    } as unknown as PricingMenu,
  },
  sacramento: { prices: californiaPrices, menu: californiaMenu as unknown as PricingMenu },
  inland_empire: { prices: californiaPrices, menu: californiaMenu as unknown as PricingMenu },
  central_coast: {
    prices: { photo: 279, drone: 70, video: 0 },
    menu: { packages: [photosDrone(349), launch(399), social], notes: [SIZE_NOTE] } as unknown as PricingMenu,
  },
};
