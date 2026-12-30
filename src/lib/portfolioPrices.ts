/**
 * Prices on an agent page (/portfolio/[slug]). An area template can override
 * any of them in its content.prices (dollars); a missing key = the default here.
 */
export interface PortfolioPrices {
  /**
   * The headline Listing Package: photos + Zillow 3D tour + floor plan
   * (2026-12-09). 0 = not offered: the market shows photos as the headline,
   * as before. Only Portland offers it (its shooters do Zillow 3D).
   */
  listingPackage: number;
  /** Photos only. */
  photo: number;
  /** Zillow 3D tour + floor plan add-on. 0 = not offered in the market (no 3D tile, row or booking option). */
  zillow3d: number;
  drone: number;
  floorPlans: number;
  staging: number;
  twilight: number;
  video: number;
  /** Short social media reel (30–45 s), an add-on / package part (2026-12-10). 0 = not offered. */
  reel: number;
  /** Photos + drone + floor plan + walkthrough video; never the 3D tour (an add-on on top). */
  bundle: number;
  /** Custom flyers (print media): the 100-flyer price, shown as "starting at". */
  flyers: number;
  /** The bigger flyer runs (agent pages' "250 for $229 · 500 for $299", same in every market; lib/bookingMenu.ts flyerTiers). */
  flyers250: number;
  flyers500: number;
  /**
   * Social video add-on (2026-12-29): a vertical 30 to 60 s agent-on-camera
   * video. Offered in every market at the price the launch kit pages show;
   * 0 = off. Not the same thing as `reel` (a market's listing reel).
   */
  socialVideo: number;
  /** Pricing sheet only (lib/pricingSheet.ts): the social media edit add-on and "The Full Package". */
  socialEdit: number;
  fullPackage: number;
}

// Lukas's own markets keep these (2026-12-09: drive time keeps them high).
// The Listing Package and Zillow 3D are off (0) by default; a market that
// offers them (Portland) sets both in markets.prices.
export const DEFAULT_PORTFOLIO_PRICES: PortfolioPrices = {
  listingPackage: 0,
  photo: 300,
  zillow3d: 0,
  drone: 100,
  floorPlans: 50,
  staging: 50,
  twilight: 50,
  video: 400,
  reel: 0,
  bundle: 650,
  flyers: 149,
  flyers250: 229,
  flyers500: 299,
  socialVideo: 99,
  socialEdit: 100,
  fullPackage: 700,
};

/** Editor labels, in display order (the agent page's price list; the sheet-only keys aren't on it). */
export const PORTFOLIO_PRICE_ITEMS: { key: keyof PortfolioPrices; label: string; addOn?: boolean }[] = [
  { key: "listingPackage", label: "Listing Package (photos + 3D + floor plan; 0 = off)" },
  { key: "photo", label: "Photos" },
  { key: "zillow3d", label: "Zillow 3D tour (0 = off)", addOn: true },
  { key: "drone", label: "Drone", addOn: true },
  { key: "floorPlans", label: "Floor plans", addOn: true },
  { key: "staging", label: "Staging", addOn: true },
  { key: "twilight", label: "Twilight", addOn: true },
  { key: "video", label: "Video (0 = off)" },
  { key: "reel", label: "Social reel (0 = off)", addOn: true },
  { key: "bundle", label: "Everything bundle (photos, drone, floor plan, video)" },
  { key: "flyers", label: "Custom flyers (100)" },
  { key: "flyers250", label: "Custom flyers (250)" },
  { key: "flyers500", label: "Custom flyers (500)" },
  { key: "socialVideo", label: "Social video, agent on camera (0 = off)", addOn: true },
];

/** Keeps only valid, non-negative whole-dollar overrides. */
export function cleanPortfolioPrices(p: Partial<PortfolioPrices> | null | undefined): Partial<PortfolioPrices> {
  const out: Partial<PortfolioPrices> = {};
  for (const key of Object.keys(DEFAULT_PORTFOLIO_PRICES) as (keyof PortfolioPrices)[]) {
    const v = p?.[key];
    if (typeof v === "number" && Number.isFinite(v) && v >= 0) out[key] = Math.round(v);
  }
  return out;
}

export function resolvePortfolioPrices(p: Partial<PortfolioPrices> | null | undefined): PortfolioPrices {
  return { ...DEFAULT_PORTFOLIO_PRICES, ...cleanPortfolioPrices(p) };
}

/**
 * A market's effective list: the defaults ← its pricing template's prices ←
 * its own overrides (`markets.prices`). The pricing template row always wins
 * over the defaults for the keys it sets; a market override wins over both.
 */
export function resolveMarketPortfolioPrices(
  template: Partial<PortfolioPrices> | null | undefined,
  overrides: Partial<PortfolioPrices> | null | undefined
): PortfolioPrices {
  return resolvePortfolioPrices({ ...cleanPortfolioPrices(template), ...cleanPortfolioPrices(overrides) });
}

/** "$300", or "+$100" for an add-on. */
export function formatPrice(n: number, addOn = false): string {
  return `${addOn ? "+" : ""}$${n.toLocaleString("en-US")}`;
}
