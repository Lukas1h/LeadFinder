import type { PortfolioPrices } from "@/lib/portfolioPrices";
import {
  addOnPrice,
  packageLine,
  quoteServices,
  resolveMenu,
  SERVICE_LABELS,
  SERVICE_NOTES,
  SERVICE_SHORT_LABELS,
  servicePrice,
  SOCIAL_KIT,
  type MenuService,
  type PricingMenu,
} from "@/lib/pricingMenu";

export { SOCIAL_KIT };

/**
 * The booking page's menu (2026-12-29, /a/book and /a/<token>/book): what a
 * market sells as packages and add-ons, and the live price of a pick. Pure and
 * client-safe (no db), so the page's price preview and the server's line items
 * come from the same code. lib/bookingRequests.ts resolves the market's prices
 * and menu (resolveBookingPricing) and builds this with buildBookingMenu.
 *
 * One source of truth (2026-12-29 package system): packages and add-ons are
 * the market's (markets.pricing_menu + its prices, lib/pricingMenu.ts), named
 * and described by pricingMenu's SERVICE_LABELS / SERVICE_NOTES / SOCIAL_KIT.
 * The booking carousel, its upsell and the booking page's "Add-ons" after
 * booking (postBookingAddOns) all read menu.addOns, so an add-on is offered in
 * all of them or none. The social kit is the one free thing: a pre-checked $0
 * add-on the agent can uncheck.
 */

/** Booking keys ("tour3d" = the Zillow 3D tour, MenuService "zillow3d"). */
export const BOOKING_SERVICES = ["photos", "drone", "floorPlan", "tour3d", "reel", "socialWalkthrough", "video"] as const;
export type BookingService = (typeof BOOKING_SERVICES)[number];

/**
 * Add-ons are booking services, plus extras that aren't shoot services:
 * twilight and virtual staging (per image), printed flyers (a run of 100 to
 * 300) and the free social kit.
 */
export type BookingAddOnKey = Exclude<BookingService, "photos"> | "twilight" | "staging" | "flyers" | "socialKit";
export const BOOKING_ADD_ON_KEYS: readonly BookingAddOnKey[] = [
  "socialKit",
  "drone",
  "floorPlan",
  "tour3d",
  "reel",
  "socialWalkthrough",
  "video",
  "twilight",
  "staging",
  "flyers",
];
/** Add-ons that don't need the shoot (made from the photos), so they can still be added after it. */
export const AFTER_SHOOT_ADD_ONS: readonly BookingAddOnKey[] = ["socialKit", "reel", "twilight", "staging", "flyers"];

/** Old add-on keys still in saved requests: the 2026-12-29 "social video" was the listing reel. */
export function normalizeAddOnKey(key: unknown): BookingAddOnKey | null {
  if (key === "socialVideo" || key === "social_video") return "reel";
  return typeof key === "string" && (BOOKING_ADD_ON_KEYS as readonly string[]).includes(key) ? (key as BookingAddOnKey) : null;
}

/** Flyer runs an agent can pick: 100 to 300 in steps of 50. */
export const FLYER_QUANTITIES = [100, 150, 200, 250, 300] as const;
export const DEFAULT_FLYER_QUANTITY = 100;

/** A run's price: the first 100 at prices.flyers, each further 50 at prices.flyersPer50 ($99, $124, $149, $174, $199). */
export function flyersPrice(prices: PortfolioPrices, quantity: number): number {
  if (prices.flyers <= 0) return 0;
  const q = normalizeFlyerQuantity(quantity);
  return prices.flyers + ((q - DEFAULT_FLYER_QUANTITY) / 50) * Math.max(0, prices.flyersPer50);
}

/** Each run and its price in this market; none when flyers aren't offered. */
export function flyerTiers(prices: PortfolioPrices): { quantity: number; price: number }[] {
  if (prices.flyers <= 0) return [];
  return FLYER_QUANTITIES.map((quantity) => ({ quantity, price: flyersPrice(prices, quantity) }));
}

/** Snaps anything to an offered quantity (default 100). */
export function normalizeFlyerQuantity(quantity: unknown): number {
  const n = typeof quantity === "number" ? quantity : Number(quantity);
  return (FLYER_QUANTITIES as readonly number[]).includes(n) ? n : DEFAULT_FLYER_QUANTITY;
}

/** One line under each add-on so agents know what they're getting. */
export const ADD_ON_NOTES: Record<BookingAddOnKey, string> = {
  socialKit: SOCIAL_KIT.note,
  drone: SERVICE_NOTES.drone,
  floorPlan: SERVICE_NOTES.floorPlan,
  tour3d: SERVICE_NOTES.zillow3d,
  reel: SERVICE_NOTES.reel,
  socialWalkthrough: SERVICE_NOTES.socialWalkthrough,
  video: SERVICE_NOTES.video,
  twilight: "A dusk sky edited into the front photo, per image",
  staging: "Furniture added to an empty room, per image",
  flyers: "Designed for this listing and printed, double-sided",
};

/** Line-item wording for an add-on (the booking and an add-on requested later read the same). */
export function addOnLineDescription(key: BookingAddOnKey, name: string, flyerQuantity = DEFAULT_FLYER_QUANTITY): string {
  if (key === "flyers") return `Printed flyers (${normalizeFlyerQuantity(flyerQuantity)})`;
  if (key === "twilight" || key === "staging") return `${name} (per image)`;
  if (key === "socialKit") return `${SOCIAL_KIT.name} (free)`;
  return name;
}

/** When in the day suits them. Lukas still confirms the actual time. */
export const PREFERRED_TIMES = [
  { key: "morning", label: "Morning", hint: "8 to 11", startHour: 9 },
  { key: "midday", label: "Midday", hint: "11 to 2", startHour: 12 },
  { key: "afternoon", label: "Afternoon", hint: "2 to 5", startHour: 15 },
  { key: "any", label: "Any time", hint: "We'll suggest one", startHour: 10 },
] as const;
export type PreferredTime = (typeof PREFERRED_TIMES)[number]["key"];

/** How far out the calendar reaches. */
export const BOOKING_CALENDAR_DAYS = 60;

export interface BookingPackageOption {
  /** A markets.pricing_menu package key; "photos" = photos only. */
  key: string;
  name: string;
  price: number;
  /** Booking services it covers (always includes "photos"). */
  includes: BookingService[];
  tagline?: string;
  /** The highlighted one ("Most booked"). */
  featured?: boolean;
  /** What its parts cost à la carte (>= price); "save $X" = partsTotal - price when > 0. */
  partsTotal: number;
  /** Add-on prices on this package that differ from menu.addOns (Social Package: drone +$99). */
  addOnPrices?: Partial<Record<BookingAddOnKey, number>>;
}

export interface BookingAddOnOption {
  key: BookingAddOnKey;
  name: string;
  /** The market's price (a package may differ: addOnPriceFor). Flyers: the 100 run ("from"); `quantities` has each run's. The social kit: 0 (free). */
  price: number;
  /** What it is (ADD_ON_NOTES). */
  note?: string;
  /** "per image" for twilight and staging. */
  unit?: string;
  /** Flyers only: the runs to pick from, each with its price. */
  quantities?: { quantity: number; price: number }[];
  /** The one add-on to nudge ("Popular"); at most one. */
  popular?: boolean;
  /** The social kit: free and pre-checked; the agent can uncheck it. */
  free?: boolean;
  defaultOn?: boolean;
}

export interface BookingMenu {
  /** "Portland", "Eugene"…; "" when unknown. */
  area: string;
  marketKey: string | null;
  /** Cheapest first; the first is always photos only. */
  packages: BookingPackageOption[];
  /** Everything offered on top of a package; the page hides add-ons the chosen package already covers. */
  addOns: BookingAddOnOption[];
  /** Free with every package (the social kit); in the flow it's the pre-checked socialKit add-on. */
  included: { key: string; name: string; note: string }[];
  /** The market's small print ("Homes over 3,000 sq ft: +$50…"). */
  notes: string[];
  /** Raw inputs, so quoteBooking can price exactly like the server. */
  prices: PortfolioPrices;
  menu: PricingMenu | null;
}

export interface BookingQuoteLine {
  description: string;
  amount: number;
}

export interface BookingQuote {
  /** Priced lines; the free social kit is in `included` (when checked), not here. */
  lines: BookingQuoteLine[];
  included: { name: string; note: string }[];
  total: number;
  /** The booking services billed (package includes + service add-ons, unoffered dropped). */
  services: BookingService[];
}

export interface BookingUpsell {
  /** The package to switch to (it covers everything picked). */
  packageKey: string;
  name: string;
  /** Dollars over the current quote: > 0 = adds something for that much; < 0 = the same and more for less. Never 0. */
  extra: number;
  /** Short labels of what it adds ("Drone", "Listing reel"); may be empty when it only saves. */
  adds: string[];
}

export function bookingToMenuService(s: BookingService): MenuService {
  return s === "tour3d" ? "zillow3d" : s;
}

const menuToBookingService = (s: MenuService): BookingService => (s === "zillow3d" ? "tour3d" : s);

/** The booking services this market offers: every service priced above 0. */
export function offeredBookingServices(prices: PortfolioPrices): BookingService[] {
  return BOOKING_SERVICES.filter((s) => servicePrice(prices, bookingToMenuService(s)) > 0);
}

/** Line items for picked services with no package chosen (Lukas's own booking form): the cheapest mix of a package and à-la-carte items. */
export function bookingQuote(services: BookingService[], prices: PortfolioPrices, menu: PricingMenu | null): BookingQuoteLine[] {
  const offered = offeredBookingServices(prices);
  const picked = services.filter((s) => offered.includes(s));
  return quoteServices(prices, menu, picked.map(bookingToMenuService))?.lines ?? [];
}

export function buildBookingMenu(input: { area: string; marketKey: string | null; prices: PortfolioPrices; menu: PricingMenu | null }): BookingMenu {
  const { area, marketKey, prices, menu } = input;
  const photosPackage: BookingPackageOption = {
    key: "photos",
    name: "Photos",
    price: prices.photo,
    includes: ["photos"],
    tagline: "Interior and exterior",
    partsTotal: prices.photo,
  };
  const packages: BookingPackageOption[] = [];
  for (const pkg of resolveMenu(prices, menu)?.packages ?? []) {
    if (pkg.includes.length === 1 && pkg.includes[0] === "photos") continue;
    const addOnPrices: Partial<Record<BookingAddOnKey, number>> = {};
    for (const [s, v] of Object.entries(pkg.addOnPrices ?? {})) addOnPrices[menuToBookingService(s as MenuService) as BookingAddOnKey] = v;
    packages.push({
      key: pkg.key,
      name: pkg.name,
      price: pkg.price,
      includes: pkg.includes.map(menuToBookingService),
      partsTotal: pkg.partsTotal,
      ...(pkg.tagline !== undefined ? { tagline: pkg.tagline } : {}),
      ...(pkg.featured !== undefined ? { featured: pkg.featured } : {}),
      ...(Object.keys(addOnPrices).length ? { addOnPrices } : {}),
    });
  }
  const sortedPackages = [photosPackage, ...packages.sort((a, b) => a.price - b.price)];

  const offered = offeredBookingServices(prices);
  const popularKey: BookingAddOnKey | null = offered.includes("drone") ? "drone" : null;
  const addOns: BookingAddOnOption[] = [
    { key: "socialKit", name: SOCIAL_KIT.name, price: 0, note: SOCIAL_KIT.note, free: true, defaultOn: true },
  ];
  for (const key of ["drone", "floorPlan", "tour3d", "reel", "socialWalkthrough", "video"] as const) {
    if (!offered.includes(key)) continue;
    const menuKey = bookingToMenuService(key);
    addOns.push({
      key,
      name: SERVICE_LABELS[menuKey],
      price: servicePrice(prices, menuKey),
      note: ADD_ON_NOTES[key],
      ...(key === popularKey ? { popular: true } : {}),
    });
  }
  if (prices.twilight > 0) addOns.push({ key: "twilight", name: "Twilight", price: prices.twilight, unit: "per image", note: ADD_ON_NOTES.twilight });
  if (prices.staging > 0) addOns.push({ key: "staging", name: "Virtual staging", price: prices.staging, unit: "per image", note: ADD_ON_NOTES.staging });
  if (prices.flyers > 0) {
    addOns.push({ key: "flyers", name: "Printed flyers", price: prices.flyers, note: ADD_ON_NOTES.flyers, quantities: flyerTiers(prices) });
  }

  return {
    area,
    marketKey,
    packages: sortedPackages,
    addOns,
    included: [{ ...SOCIAL_KIT }],
    notes: menu?.notes ?? [],
    prices,
    menu,
  };
}

function pickPackage(menu: BookingMenu, packageKey: string): BookingPackageOption | undefined {
  return menu.packages.find((p) => p.key === packageKey) ?? menu.packages.find((p) => p.key === "photos") ?? menu.packages[0];
}

/** What an add-on costs on top of this package (the package's own price for it, else the market's); flyers: that run. */
export function addOnPriceFor(menu: BookingMenu, packageKey: string, key: BookingAddOnKey, flyerQuantity: number = DEFAULT_FLYER_QUANTITY): number {
  const addOn = menu.addOns.find((a) => a.key === key);
  if (!addOn) return 0;
  if (key === "flyers") return flyersPrice(menu.prices, flyerQuantity);
  if (key === "socialKit") return 0;
  const pkg = pickPackage(menu, packageKey);
  if ((BOOKING_SERVICES as readonly string[]).includes(key)) {
    const s = bookingToMenuService(key as BookingService);
    return addOnPrice(menu.prices, { addOnPrices: pkg?.addOnPrices as Partial<Record<MenuService, number>> | undefined }, s);
  }
  return addOn.price;
}

/** The add-ons that make sense on this package: everything offered except what it already includes. */
export function addOnsForPackage(menu: BookingMenu, packageKey: string): BookingAddOnOption[] {
  const pkg = pickPackage(menu, packageKey);
  const has = new Set<string>(pkg?.includes ?? []);
  return menu.addOns.filter((a) => !has.has(a.key));
}

/**
 * The price of a pick, exactly as picked (2026-12-29): the chosen package,
 * then each checked add-on it doesn't already include at its price on that
 * package (Social Package + drone = $379 + $99). The server bills the same.
 */
export function quoteBooking(
  menu: BookingMenu,
  packageKey: string,
  addOns: readonly string[],
  flyerQuantity: number = DEFAULT_FLYER_QUANTITY,
): BookingQuote {
  const pkg = pickPackage(menu, packageKey);
  if (!pkg) return { lines: [], included: [], total: 0, services: [] };
  const picked = new Set<BookingAddOnKey>();
  for (const raw of addOns) {
    const key = normalizeAddOnKey(raw);
    if (key && menu.addOns.some((a) => a.key === key)) picked.add(key);
  }
  const included = picked.has("socialKit") ? [{ name: SOCIAL_KIT.name, note: SOCIAL_KIT.note }] : [];
  const lines: BookingQuoteLine[] = [
    pkg.key === "photos" ? { description: "Interior + exterior photos", amount: pkg.price } : packageLine({ name: pkg.name, price: pkg.price, includes: pkg.includes.map(bookingToMenuService) }),
  ];
  const services = new Set<BookingService>(pkg.includes);
  for (const s of BOOKING_SERVICES) {
    if (s === "photos" || services.has(s) || !picked.has(s as BookingAddOnKey)) continue;
    services.add(s);
    lines.push({ description: SERVICE_LABELS[bookingToMenuService(s)], amount: addOnPriceFor(menu, pkg.key, s as BookingAddOnKey) });
  }
  for (const key of ["twilight", "staging", "flyers"] as const) {
    if (!picked.has(key)) continue;
    const addOn = menu.addOns.find((a) => a.key === key)!;
    lines.push({ description: addOnLineDescription(key, addOn.name, flyerQuantity), amount: addOnPriceFor(menu, pkg.key, key, flyerQuantity) });
  }
  return { lines, included, total: lines.reduce((t, l) => t + l.amount, 0), services: BOOKING_SERVICES.filter((s) => services.has(s)) };
}

/**
 * What a booking's page offers under "Add-ons" (2026-12-29): the same
 * menu.addOns the carousel offered, minus what the booking already has
 * (its package's services and the add-ons picked or requested). Once shot,
 * only the add-ons made from the photos (AFTER_SHOOT_ADD_ONS).
 */
export function postBookingAddOns(
  menu: BookingMenu,
  booked: { services: readonly string[]; addOns: readonly string[] },
  shot: boolean,
): BookingAddOnOption[] {
  const has = new Set<string>([...booked.services, ...booked.addOns.map((k) => normalizeAddOnKey(k) ?? k)]);
  return menu.addOns.filter((a) => !has.has(a.key) && (!shot || AFTER_SHOOT_ADD_ONS.includes(a.key)));
}

/**
 * One package to suggest, only when it's a real upgrade for what's picked: it
 * covers every service they picked (never a downgrade, so the Social and
 * Launch packages, different shapes, never upsell into each other) and either
 * adds something for at most +$150, or costs less for the same and more. Never
 * a +$0 offer.
 */
export function upsellFor(
  menu: BookingMenu,
  packageKey: string,
  addOns: readonly string[],
  flyerQuantity: number = DEFAULT_FLYER_QUANTITY,
): BookingUpsell | null {
  const current = quoteBooking(menu, packageKey, addOns, flyerQuantity);
  const currentPackage = pickPackage(menu, packageKey);
  if (!currentPackage) return null;
  let best: { pkg: BookingPackageOption; extra: number; adds: string[] } | null = null;
  for (const pkg of menu.packages) {
    if (pkg.key === currentPackage.key) continue;
    if (!current.services.every((s) => pkg.includes.includes(s))) continue;
    const added = pkg.includes.filter((s) => !current.services.includes(s));
    const extra = quoteBooking(menu, pkg.key, addOns, flyerQuantity).total - current.total;
    const ok = extra < 0 || (extra > 0 && extra <= 150 && added.length > 0);
    if (!ok) continue;
    if (!best || extra < best.extra) {
      best = {
        pkg,
        extra,
        adds: BOOKING_SERVICES.filter((s) => added.includes(s)).map((s) => SERVICE_SHORT_LABELS[bookingToMenuService(s)]),
      };
    }
  }
  return best ? { packageKey: best.pkg.key, name: best.pkg.name, extra: best.extra, adds: best.adds } : null;
}
