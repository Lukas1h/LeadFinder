import { formatPrice, type PortfolioPrices } from "@/lib/portfolioPrices";

/**
 * A market's packages (2026-12-10, exports/pricing-report): named bundles of
 * services at one price, stored on the market row (`markets.pricing_menu`) and
 * rendered everywhere prices show (agent and area pages, the pricing sheet
 * PDF, the booking form's line items, {{packagePrice}}). A market with no menu
 * (null, Lukas's own markets today) keeps the original photos + bundle layout.
 *
 * Services are priced à la carte from the market's PortfolioPrices; a price of
 * 0 means the market doesn't offer that service (no package that needs it is
 * shown, no add-on row, no booking option).
 */
export const MENU_SERVICES = ["photos", "drone", "floorPlan", "zillow3d", "reel", "video"] as const;
export type MenuService = (typeof MENU_SERVICES)[number];

export interface MarketPackage {
  /** Stable id ("listing"); lowercase letters, digits and dashes. */
  key: string;
  /** "Listing Package". */
  name: string;
  /** Whole dollars. */
  price: number;
  /** What's in it; "zillow3d" includes its floor plan. Every package includes photos. */
  includes: MenuService[];
  /** Optional one-liner under the name ("For most listings"). */
  tagline?: string;
  /** The highlighted one ("Most booked"); at most one per market. */
  featured?: boolean;
}

export interface PricingMenu {
  packages: MarketPackage[];
  /** Small print under the prices ("Homes over 3,000 sq ft: +$50 per additional 1,000 sq ft"). */
  notes: string[];
}

/** Agent-facing names, used on every surface. */
export const SERVICE_LABELS: Record<MenuService, string> = {
  photos: "Interior & exterior photos",
  drone: "Aerial drone photos",
  floorPlan: "Floor plan",
  zillow3d: "Zillow 3D tour + floor plan",
  reel: "Social media reel",
  video: "Cinematic walkthrough film",
};

/** Short names for tight spots (booking tiles, line items). */
export const SERVICE_SHORT_LABELS: Record<MenuService, string> = {
  photos: "Photos",
  drone: "Drone",
  floorPlan: "Floor plan",
  zillow3d: "Zillow 3D tour",
  reel: "Social reel",
  video: "Walkthrough film",
};

/** The à-la-carte price of a service in this market; 0 = not offered. */
export function servicePrice(prices: PortfolioPrices, s: MenuService): number {
  switch (s) {
    case "photos":
      return prices.photo;
    case "drone":
      return prices.drone;
    case "floorPlan":
      return prices.floorPlans;
    case "zillow3d":
      return prices.zillow3d;
    case "reel":
      return prices.reel;
    case "video":
      return prices.video;
  }
}

export function offersService(prices: PortfolioPrices, s: MenuService): boolean {
  return servicePrice(prices, s) > 0;
}

const isService = (s: unknown): s is MenuService => typeof s === "string" && (MENU_SERVICES as readonly string[]).includes(s);

/** Keeps only well-formed packages (photos always included, services deduped, in MENU_SERVICES order), at most one featured. Null/empty in = null out. */
export function cleanPricingMenu(raw: unknown): PricingMenu | null {
  if (!raw || typeof raw !== "object") return null;
  const r = raw as { packages?: unknown; notes?: unknown };
  const seen = new Set<string>();
  let featuredTaken = false;
  const packages: MarketPackage[] = [];
  for (const p of Array.isArray(r.packages) ? r.packages : []) {
    if (!p || typeof p !== "object") continue;
    const o = p as Record<string, unknown>;
    const name = typeof o.name === "string" ? o.name.trim() : "";
    const price = typeof o.price === "number" && Number.isFinite(o.price) && o.price > 0 ? Math.round(o.price) : 0;
    if (!name || !price) continue;
    let key = typeof o.key === "string" && o.key.trim() ? o.key.trim().toLowerCase() : name.toLowerCase();
    key = key.replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "") || "package";
    while (seen.has(key)) key += "-2";
    seen.add(key);
    const inc = new Set<MenuService>(["photos", ...(Array.isArray(o.includes) ? o.includes.filter(isService) : [])]);
    const tagline = typeof o.tagline === "string" && o.tagline.trim() ? o.tagline.trim() : undefined;
    const featured = o.featured === true && !featuredTaken;
    if (featured) featuredTaken = true;
    packages.push({ key, name, price, includes: MENU_SERVICES.filter((s) => inc.has(s)), ...(tagline ? { tagline } : {}), ...(featured ? { featured } : {}) });
  }
  const notes = (Array.isArray(r.notes) ? r.notes : []).filter((n): n is string => typeof n === "string" && n.trim() !== "").map((n) => n.trim());
  if (packages.length === 0 && notes.length === 0) return null;
  return { packages, notes };
}

/** One add-on row. */
export interface MenuAddOn {
  key: MenuService | "staging" | "twilight";
  name: string;
  price: number;
  /** "per image" for staging and twilight. */
  unit?: string;
}

/** Everything a page or sheet needs to draw the market's pricing. */
export interface ResolvedMenu {
  /** Photos only, the entry price. */
  photos: number;
  /** Packages this market can actually deliver (every included service offered), cheapest first. */
  packages: (MarketPackage & { /** What the parts cost à la carte, for "save $X". */ partsTotal: number })[];
  /** The featured package, else null. */
  featured: (MarketPackage & { partsTotal: number }) | null;
  /** Add-ons on top of photos or a package (offered services other than photos, then staging/twilight per image). */
  addOns: MenuAddOn[];
  notes: string[];
}

/** Floor plan is covered wherever the Zillow 3D tour is (the tour comes with one). */
function covered(includes: readonly MenuService[]): Set<MenuService> {
  const c = new Set(includes);
  if (c.has("zillow3d")) c.add("floorPlan");
  return c;
}

export function resolveMenu(prices: PortfolioPrices, menu: PricingMenu | null | undefined): ResolvedMenu | null {
  if (!menu) return null;
  const packages = menu.packages
    .filter((p) => p.includes.every((s) => offersService(prices, s)))
    .map((p) => {
      const c = covered(p.includes);
      const parts = MENU_SERVICES.filter((s) => p.includes.includes(s) && !(s === "floorPlan" && c.has("zillow3d")));
      return { ...p, partsTotal: parts.reduce((t, s) => t + servicePrice(prices, s), 0) };
    })
    .sort((a, b) => a.price - b.price);
  const addOns: MenuAddOn[] = MENU_SERVICES.filter((s) => s !== "photos" && offersService(prices, s)).map((s) => ({
    key: s,
    name: SERVICE_LABELS[s],
    price: servicePrice(prices, s),
  }));
  if (prices.staging > 0) addOns.push({ key: "staging", name: "Virtual staging", price: prices.staging, unit: "per image" });
  if (prices.twilight > 0) addOns.push({ key: "twilight", name: "Virtual twilight", price: prices.twilight, unit: "per image" });
  return {
    photos: prices.photo,
    packages,
    featured: packages.find((p) => p.featured) ?? null,
    addOns,
    notes: menu.notes,
  };
}

export interface QuoteLine {
  description: string;
  amount: number;
}

/**
 * The cheapest way to price what an agent picked: every package is tried
 * (plus none), whatever it doesn't cover priced à la carte; lowest total
 * wins, so a package that costs less than the parts they picked is used even
 * if it adds something (ties: fewest extras, then the bigger package). Unoffered services are
 * dropped. Returns null when nothing billable was picked.
 */
export function quoteServices(prices: PortfolioPrices, menu: PricingMenu | null | undefined, picked: readonly MenuService[]): { lines: QuoteLine[]; total: number; packageKey: string | null } | null {
  const want = new Set(picked.filter((s) => offersService(prices, s)));
  if (want.has("zillow3d")) want.delete("floorPlan");
  if (want.size === 0) return null;
  const resolved = resolveMenu(prices, menu);
  type Option = { lines: QuoteLine[]; total: number; size: number; extras: number; packageKey: string | null };
  const alaCarte = (rest: Iterable<MenuService>): QuoteLine[] =>
    MENU_SERVICES.filter((s) => [...rest].includes(s)).map((s) => ({
      description: s === "photos" ? "Interior + exterior photos" : SERVICE_LABELS[s],
      amount: servicePrice(prices, s),
    }));
  const options: Option[] = [];
  const none = alaCarte(want);
  options.push({ lines: none, total: none.reduce((t, l) => t + l.amount, 0), size: 0, extras: 0, packageKey: null });
  for (const p of resolved?.packages ?? []) {
    const c = covered(p.includes);
    // A package with extras they didn't pick still counts when it's cheaper
    // (photos + drone → the Listing Package, floor plan included).
    const extras = p.includes.filter((s) => !want.has(s) && !(s === "floorPlan" && want.has("zillow3d"))).length;
    const rest = [...want].filter((s) => !c.has(s));
    const lines = [{ description: `${p.name}: ${p.includes.map((s) => SERVICE_SHORT_LABELS[s]).join(", ")}`, amount: p.price }, ...alaCarte(rest)];
    options.push({ lines, total: lines.reduce((t, l) => t + l.amount, 0), size: p.includes.length, extras, packageKey: p.key });
  }
  // Cheapest first; on a tie, the one with nothing unasked-for, then the bigger package.
  options.sort((a, b) => a.total - b.total || a.extras - b.extras || b.size - a.size);
  const best = options[0];
  return { lines: best.lines, total: best.total, packageKey: best.packageKey };
}

/** {{packagePrice}}: the featured package's price, else the cheapest package's; a market with no menu keeps the old Listing Package price (0 = off). */
export function headlinePrice(prices: PortfolioPrices, menu: PricingMenu | null | undefined): number {
  const r = resolveMenu(prices, menu);
  return r?.featured?.price ?? r?.packages[0]?.price ?? prices.listingPackage;
}

export { formatPrice };
