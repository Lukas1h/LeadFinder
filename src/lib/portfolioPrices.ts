/**
 * Prices on an agent page (/portfolio/[slug]). An area template can override
 * any of them in its content.prices (dollars); a missing key = the default here.
 */
export interface PortfolioPrices {
  /** Photos only (interior and exterior), the first rung of every market's ladder. */
  photo: number;
  /**
   * À-la-carte add-ons (2026-12-29 package system, docs/AGENT-GUIDE.md
   * "Packages and add-ons"). 0 = the market doesn't offer it: no add-on row,
   * no package that needs it, no booking option. A package can price an
   * add-on differently (MarketPackage.addOnPrices: drone +$99 on the Social
   * Package).
   */
  drone: number;
  floorPlans: number;
  /** Zillow 3D tour (just the tour; the floor plan is its own add-on). */
  zillow3d: number;
  /** Listing reel: a vertical social video made from the listing photos. */
  reel: number;
  /** Social walkthrough: a short vertical video shot on site (Portland only). Not the listing reel. */
  socialWalkthrough: number;
  /** Cinematic walkthrough film. */
  video: number;
  /** Per image. */
  staging: number;
  /** Per image. */
  twilight: number;
  /** Printed flyers: the first 100. */
  flyers: number;
  /** Printed flyers: each further 50 (lib/bookingMenu.ts flyersPrice). */
  flyersPer50: number;
  /**
   * Zillow Showcase add-on (3D tour + interactive floor plan, for Showcase
   * listings). Stored for the 360 workflow; 0 = not offered. No surface reads
   * it yet, so it isn't in PORTFOLIO_PRICE_ITEMS and isn't rendered anywhere.
   */
  showcase: number;
}

// The standard prices = Local's ladder (2026-12-29). Markets override in
// markets.prices; 0 there means the market doesn't offer it.
export const DEFAULT_PORTFOLIO_PRICES: PortfolioPrices = {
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

/** Editor labels, in display order. */
export const PORTFOLIO_PRICE_ITEMS: { key: keyof PortfolioPrices; label: string; addOn?: boolean }[] = [
  { key: "photo", label: "Photos" },
  { key: "drone", label: "Drone (0 = off)", addOn: true },
  { key: "floorPlans", label: "Floor plan (0 = off)", addOn: true },
  { key: "zillow3d", label: "Zillow 3D tour (0 = off)", addOn: true },
  { key: "reel", label: "Listing reel, made from the photos (0 = off)", addOn: true },
  { key: "socialWalkthrough", label: "Social walkthrough, shot on site (0 = off)", addOn: true },
  { key: "video", label: "Cinematic walkthrough film (0 = off)", addOn: true },
  { key: "staging", label: "Virtual staging, per image", addOn: true },
  { key: "twilight", label: "Twilight, per image", addOn: true },
  { key: "flyers", label: "Printed flyers, first 100" },
  { key: "flyersPer50", label: "Printed flyers, each further 50" },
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
