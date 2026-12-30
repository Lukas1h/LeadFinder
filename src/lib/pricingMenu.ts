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
 * shown, no add-on row, no booking option). The ladder every market follows
 * (2026-12-29): Photos, Photos + Drone, Launch, Social, Signature, Showcase
 * (Portland), each market showing the rungs it delivers.
 */
export const MENU_SERVICES = ["photos", "drone", "floorPlan", "zillow3d", "reel", "socialWalkthrough", "video"] as const;
export type MenuService = (typeof MENU_SERVICES)[number];

export interface MarketPackage {
  /** Stable id ("launch"); lowercase letters, digits and dashes. */
  key: string;
  /** "Launch Package". */
  name: string;
  /** Whole dollars. */
  price: number;
  /** What's in it. Every package includes photos (and the free social kit, SOCIAL_KIT). */
  includes: MenuService[];
  /** Optional one-liner under the name ("For most listings"). */
  tagline?: string;
  /** The highlighted one ("Most booked") on menus and price cards; at most one per market. Doesn't set the texted price. */
  featured?: boolean;
  /** The one outreach quotes ({{packagePrice}}, the launch-kit card): the cheap entry offer, kept apart from featured (2026-12-29). At most one per market. */
  quoted?: boolean;
  /** Add-on prices on this package that differ from the market's à-la-carte price (Social Package: drone +$99). */
  addOnPrices?: Partial<Record<MenuService, number>>;
}

export interface PricingMenu {
  packages: MarketPackage[];
  /** Small print under the prices ("Homes over 3,000 sq ft: +$50 per additional 1,000 sq ft"). */
  notes: string[];
}

/**
 * The one set of names and descriptions (2026-12-29 package system): the
 * booking flow, the agent pages' price cards, the pricing sheet, the samples
 * email ({{priceMenu}}) and a booking's page all read these.
 */
export const SERVICE_LABELS: Record<MenuService, string> = {
  photos: "Interior & exterior photos",
  drone: "Aerial drone photos",
  floorPlan: "Floor plan",
  zillow3d: "Zillow 3D tour",
  reel: "Listing reel",
  socialWalkthrough: "Social walkthrough",
  video: "Cinematic walkthrough film",
};

/** Short names for tight spots (booking tiles, line items). */
export const SERVICE_SHORT_LABELS: Record<MenuService, string> = {
  photos: "Photos",
  drone: "Drone",
  floorPlan: "Floor plan",
  zillow3d: "Zillow 3D tour",
  reel: "Listing reel",
  socialWalkthrough: "Social walkthrough",
  video: "Walkthrough film",
};

/** One line on what each is. The listing reel is made from the listing photos; the social walkthrough is shot on site. */
export const SERVICE_NOTES: Record<MenuService, string> = {
  photos: "Interior and exterior photos, edited by hand",
  drone: "Aerial photos of the home and lot",
  floorPlan: "A floor plan of the home for the MLS",
  zillow3d: "A Zillow 3D tour of the home",
  reel: "A vertical social video made from your listing photos",
  socialWalkthrough: "A short vertical video shot on site, walking through the home",
  video: "A cinematic horizontal walkthrough film of the home",
};

/** Free with every package in every market, and the only free thing (an explicit $0 line). */
export const SOCIAL_KIT = {
  key: "socialKit",
  name: "Social kit",
  note: "7 posts, 3 stories, captions written",
} as const;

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
    case "socialWalkthrough":
      return prices.socialWalkthrough;
    case "video":
      return prices.video;
  }
}

export function offersService(prices: PortfolioPrices, s: MenuService): boolean {
  return servicePrice(prices, s) > 0;
}

/** An add-on's price on top of a package (its addOnPrices, else the market's à-la-carte price); 0 = not offered. */
export function addOnPrice(prices: PortfolioPrices, pkg: Pick<MarketPackage, "addOnPrices"> | null | undefined, s: MenuService): number {
  const base = servicePrice(prices, s);
  if (base <= 0) return 0;
  const own = pkg?.addOnPrices?.[s];
  return typeof own === "number" && own > 0 ? own : base;
}

const isService = (s: unknown): s is MenuService => typeof s === "string" && (MENU_SERVICES as readonly string[]).includes(s);

/** Keeps only well-formed packages (photos always included, services deduped, in MENU_SERVICES order), at most one featured and one quoted. Null/empty in = null out. */
export function cleanPricingMenu(raw: unknown): PricingMenu | null {
  if (!raw || typeof raw !== "object") return null;
  const r = raw as { packages?: unknown; notes?: unknown };
  const seen = new Set<string>();
  let featuredTaken = false;
  let quotedTaken = false;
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
    const quoted = o.quoted === true && !quotedTaken;
    if (quoted) quotedTaken = true;
    const addOnPrices: Partial<Record<MenuService, number>> = {};
    if (o.addOnPrices && typeof o.addOnPrices === "object") {
      for (const [k, v] of Object.entries(o.addOnPrices as Record<string, unknown>)) {
        if (isService(k) && k !== "photos" && !inc.has(k) && typeof v === "number" && Number.isFinite(v) && v > 0) addOnPrices[k] = Math.round(v);
      }
    }
    packages.push({
      key,
      name,
      price,
      includes: MENU_SERVICES.filter((s) => inc.has(s)),
      ...(tagline ? { tagline } : {}),
      ...(featured ? { featured } : {}),
      ...(quoted ? { quoted } : {}),
      ...(Object.keys(addOnPrices).length ? { addOnPrices } : {}),
    });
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
  /** The package outreach quotes: the quoted one, else the featured one, else the cheapest; null with no packages. */
  quoted: (MarketPackage & { partsTotal: number }) | null;
  /** Add-ons on top of photos or a package (offered services other than photos, then staging/twilight per image). */
  addOns: MenuAddOn[];
  /** Free with every package: the social kit. */
  included: { key: string; name: string; note: string }[];
  notes: string[];
}

export function resolveMenu(prices: PortfolioPrices, menu: PricingMenu | null | undefined): ResolvedMenu | null {
  if (!menu) return null;
  const packages = menu.packages
    .filter((p) => p.includes.every((s) => offersService(prices, s)))
    .map((p) => ({ ...p, partsTotal: p.includes.reduce((t, s) => t + servicePrice(prices, s), 0) }))
    .sort((a, b) => a.price - b.price);
  const addOns: MenuAddOn[] = MENU_SERVICES.filter((s) => s !== "photos" && offersService(prices, s)).map((s) => ({
    key: s,
    name: SERVICE_LABELS[s],
    price: servicePrice(prices, s),
  }));
  if (prices.twilight > 0) addOns.push({ key: "twilight", name: "Twilight", price: prices.twilight, unit: "per image" });
  if (prices.staging > 0) addOns.push({ key: "staging", name: "Virtual staging", price: prices.staging, unit: "per image" });
  return {
    photos: prices.photo,
    packages,
    featured: packages.find((p) => p.featured) ?? null,
    quoted: packages.find((p) => p.quoted) ?? packages.find((p) => p.featured) ?? packages[0] ?? null,
    addOns,
    included: [{ ...SOCIAL_KIT }],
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
  if (want.size === 0) return null;
  const resolved = resolveMenu(prices, menu);
  type Option = { lines: QuoteLine[]; total: number; size: number; extras: number; packageKey: string | null };
  const alaCarte = (rest: Iterable<MenuService>, pkg: MarketPackage | null): QuoteLine[] =>
    MENU_SERVICES.filter((s) => [...rest].includes(s)).map((s) => ({
      description: s === "photos" ? "Interior + exterior photos" : SERVICE_LABELS[s],
      amount: addOnPrice(prices, pkg, s),
    }));
  const options: Option[] = [];
  const none = alaCarte(want, null);
  options.push({ lines: none, total: none.reduce((t, l) => t + l.amount, 0), size: 0, extras: 0, packageKey: null });
  for (const p of resolved?.packages ?? []) {
    // A package with extras they didn't pick still counts when it's cheaper
    // (photos + drone + floor plan → the Launch Package).
    const extras = p.includes.filter((s) => !want.has(s)).length;
    const rest = [...want].filter((s) => !p.includes.includes(s));
    const lines = [packageLine(p), ...alaCarte(rest, p)];
    options.push({ lines, total: lines.reduce((t, l) => t + l.amount, 0), size: p.includes.length, extras, packageKey: p.key });
  }
  // Cheapest first; on a tie, the one with nothing unasked-for, then the bigger package.
  options.sort((a, b) => a.total - b.total || a.extras - b.extras || b.size - a.size);
  const best = options[0];
  return { lines: best.lines, total: best.total, packageKey: best.packageKey };
}

/** A package's line item: "Launch Package: Photos, Drone, Floor plan". */
export function packageLine(p: Pick<MarketPackage, "name" | "price" | "includes">): QuoteLine {
  return { description: `${p.name}: ${p.includes.map((s) => SERVICE_SHORT_LABELS[s]).join(", ")}`, amount: p.price };
}

/** {{packagePrice}}: the quoted package's price (ResolvedMenu.quoted), not the featured one's; no menu = the photos price. */
export function headlinePrice(prices: PortfolioPrices, menu: PricingMenu | null | undefined): number {
  return resolveMenu(prices, menu)?.quoted?.price ?? prices.photo;
}

/** {{bundlePrice}}: the cheapest package with the walkthrough film (Signature), 0 when the market has none. */
export function videoPackagePrice(prices: PortfolioPrices, menu: PricingMenu | null | undefined): number {
  return resolveMenu(prices, menu)?.packages.find((p) => p.includes.includes("video"))?.price ?? 0;
}

/**
 * {{priceMenu}}: the market's ladder and add-ons as plain text for emails
 * (the samples email), from the same definitions as every other surface:
 *
 *   Photos: $259
 *   Photos + Drone: $329 (photos, drone)
 *   ...
 *   Every package includes a free social kit: 7 posts, 3 stories, captions written.
 *   Add-ons: drone +$70, floor plan +$50, ...
 */
export function priceMenuText(prices: PortfolioPrices, menu: PricingMenu | null | undefined): string {
  const r = resolveMenu(prices, menu);
  const lower = (label: string) => (label.startsWith("Zillow") ? label : label.replace(/^\w/, (c) => c.toLowerCase()));
  const lines = [`- Photos: ${formatPrice(prices.photo)}`];
  for (const p of r?.packages ?? []) {
    if (p.includes.length === 1) continue;
    lines.push(`- ${p.name}: ${formatPrice(p.price)} (${p.includes.map((s) => lower(SERVICE_SHORT_LABELS[s])).join(", ")})`);
  }
  const out = [lines.join("\n"), `Every package includes a free ${lower(SOCIAL_KIT.name)}: ${SOCIAL_KIT.note}.`];
  const addOns = (r?.addOns ?? []).map((a) => {
    const name = a.key === "staging" || a.key === "twilight" ? lower(a.name) : lower(SERVICE_SHORT_LABELS[a.key]);
    const onPackages = a.key === "staging" || a.key === "twilight" ? [] : (r?.packages ?? []).filter((p) => !p.includes.includes(a.key as MenuService) && addOnPrice(prices, p, a.key as MenuService) !== a.price);
    const special = onPackages.map((p) => ` (${formatPrice(addOnPrice(prices, p, a.key as MenuService), true)} on the ${p.name})`).join("");
    return `${name} ${formatPrice(a.price, true)}${a.unit ? ` ${a.unit}` : ""}${special}`;
  });
  if (prices.flyers > 0) addOns.push(`printed flyers from ${formatPrice(prices.flyers)} for 100`);
  if (addOns.length) out.push(`Add-ons: ${addOns.join(", ")}.`);
  return out.join("\n\n");
}

export { formatPrice };
