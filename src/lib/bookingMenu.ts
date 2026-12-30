import type { PortfolioPrices } from "@/lib/portfolioPrices";
import {
  quoteServices,
  resolveMenu,
  SERVICE_LABELS,
  SERVICE_SHORT_LABELS,
  servicePrice,
  type MenuService,
  type PricingMenu,
} from "@/lib/pricingMenu";

/**
 * The booking page's menu (2026-12-29, /a/book and /a/<token>/book): what a
 * market sells as packages and add-ons, and the live price of a pick. Pure and
 * client-safe (no db), so the page's price preview and the server's line items
 * come from the same code. lib/bookingRequests.ts resolves the market's prices
 * and menu (resolveBookingPricing) and builds this with buildBookingMenu.
 *
 * One source of truth (2026-12-29): the booking carousel, its upsell and the
 * booking page's "Add-ons" after booking (postBookingAddOns) all read
 * menu.addOns, so an add-on is offered in all of them or none. Every market
 * gets the free social kit (menu.included) and, where priced, the social
 * video (prices.socialVideo) and printed flyers (flyerTiers: 100, 250, 500).
 */

/** Booking keys ("tour3d" = Zillow 3D tour + floor plan, MenuService "zillow3d"). */
export const BOOKING_SERVICES = ["photos", "drone", "floorPlan", "tour3d", "reel", "video"] as const;
export type BookingService = (typeof BOOKING_SERVICES)[number];

/**
 * Add-ons are booking services, plus two extras that aren't shoot services:
 * the social video (prices.socialVideo) and printed flyers (flyerTiers).
 */
export type BookingAddOnKey = Exclude<BookingService, "photos"> | "socialVideo" | "flyers";
export const BOOKING_ADD_ON_KEYS: readonly BookingAddOnKey[] = ["drone", "floorPlan", "tour3d", "reel", "video", "socialVideo", "flyers"];
/** Add-ons that don't need the shoot, so they can still be added after it. */
export const AFTER_SHOOT_ADD_ONS: readonly BookingAddOnKey[] = ["socialVideo", "flyers"];

/** Flyer runs an agent can pick (the agent pages' tiers: 100, 250, 500). */
export const FLYER_QUANTITIES = [100, 250, 500] as const;
export const DEFAULT_FLYER_QUANTITY = 100;

/** Each run and its price in this market; a tier priced 0 isn't offered. */
export function flyerTiers(prices: PortfolioPrices): { quantity: number; price: number }[] {
  const price: Record<number, number> = { 100: prices.flyers, 250: prices.flyers250, 500: prices.flyers500 };
  return FLYER_QUANTITIES.map((quantity) => ({ quantity, price: price[quantity] ?? 0 })).filter((t) => t.price > 0);
}

/** The price of a flyer run (an unknown quantity is the 100 run). */
export function flyersPrice(prices: PortfolioPrices, quantity: number): number {
  const tiers = flyerTiers(prices);
  return (tiers.find((t) => t.quantity === normalizeFlyerQuantity(quantity)) ?? tiers[0])?.price ?? 0;
}

/** Snaps anything to an offered quantity (default 100). */
export function normalizeFlyerQuantity(quantity: unknown): number {
  const n = typeof quantity === "number" ? quantity : Number(quantity);
  return (FLYER_QUANTITIES as readonly number[]).includes(n) ? n : DEFAULT_FLYER_QUANTITY;
}

/** Free with every booking, in every market (the launch kit pages promise it). */
export const SOCIAL_KIT = {
  key: "socialKit",
  name: "Social kit",
  note: "7 posts and 3 stories, captions written",
} as const;

/** One line under each add-on so agents know what they're getting. */
export const ADD_ON_NOTES: Record<BookingAddOnKey, string> = {
  drone: "Aerial photos of the home and lot",
  floorPlan: "A floor plan of the home for the MLS",
  tour3d: "Zillow 3D tour, floor plan included",
  reel: "Short vertical reel of the home, 30 to 45 s",
  video: "Horizontal walkthrough film of the home",
  socialVideo: "Vertical 30 to 60 s video of you introducing the home",
  flyers: "Designed for this listing and printed",
};

/** Line-item wording for an add-on (the booking and an add-on requested later read the same). */
export function addOnLineDescription(key: BookingAddOnKey, name: string, flyerQuantity = DEFAULT_FLYER_QUANTITY): string {
  return key === "flyers" ? `Printed flyers (${normalizeFlyerQuantity(flyerQuantity)})` : name;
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
  /** A markets.pricing_menu package key; "photos" = photos only; in a market without a menu also "listing" / "bundle". */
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
}

export interface BookingAddOnOption {
  key: BookingAddOnKey;
  name: string;
  /** Flyers: the 100 run's price ("from"); `quantities` has each run's. */
  price: number;
  /** What it is (ADD_ON_NOTES). */
  note?: string;
  /** Flyers only: the runs to pick from, each with its price. */
  quantities?: { quantity: number; price: number }[];
  /** The one add-on to nudge ("Popular"); at most one. */
  popular?: boolean;
}

export interface BookingMenu {
  /** "Portland", "Eugene"…; "" when unknown. */
  area: string;
  marketKey: string | null;
  /** Cheapest first; the first is always photos only. */
  packages: BookingPackageOption[];
  /** Everything offered on top of a package; the page hides add-ons the chosen package already covers. */
  addOns: BookingAddOnOption[];
  /** Free with every booking (the social kit), shown in every market's flow. */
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
  /** Priced lines; free inclusions (the social kit) are in `included`, not here. */
  lines: BookingQuoteLine[];
  included: { name: string; note: string }[];
  total: number;
  /** The booking services billed (package includes + service add-ons, unoffered dropped). */
  services: BookingService[];
}

export interface BookingUpsell {
  /** The bigger package to switch to. */
  packageKey: string;
  name: string;
  /** Extra dollars over the current quote (>= 0). */
  extra: number;
  /** Short labels of what it adds ("Drone", "Social reel"). */
  adds: string[];
}

export function bookingToMenuService(s: BookingService): MenuService {
  return s === "tour3d" ? "zillow3d" : s;
}

/** The booking keys this market offers: with a menu, every service priced above 0; without one, today's four (3D only where offered). */
export function offeredBookingServices(prices: PortfolioPrices, menu: PricingMenu | null): BookingService[] {
  return BOOKING_SERVICES.filter((s) =>
    menu ? servicePrice(prices, bookingToMenuService(s)) > 0 : s === "photos" || s === "drone" || s === "video" || (s === "tour3d" && prices.zillow3d > 0)
  );
}

/**
 * Line items for what they picked, at this page's prices. Photos + drone +
 * video = the bundle (a 3D tour is its own line on top, never in the bundle);
 * photos + 3D tour = the Listing Package where the market has one.
 */
export function bookingLineItemsFor(services: BookingService[], prices: PortfolioPrices): BookingQuoteLine[] {
  // 3D only where the market offers it (zillow3d > 0); elsewhere a stray "tour3d" is ignored.
  const offers3d = prices.zillow3d > 0;
  const has = (s: BookingService) => services.includes(s) && (s !== "tour3d" || offers3d);
  // The bundle never includes 3D (Chris's ~$100 3D would sink it): a 3D tour is its own line on top.
  if (has("photos") && has("drone") && has("video"))
    return [
      ...(has("tour3d") ? [{ description: "Zillow 3D Tour + Floor Plan", amount: prices.zillow3d }] : []),
      {
        description: "Photo + Video + Drone Bundle",
        amount: prices.bundle,
      },
    ];
  const items: BookingQuoteLine[] = [];
  if (has("photos") && has("tour3d") && prices.listingPackage > 0) {
    items.push({ description: "Listing Package: Photos, Zillow 3D Tour + Floor Plan", amount: prices.listingPackage });
  } else {
    if (has("photos")) items.push({ description: "Interior + Exterior", amount: prices.photo });
    if (has("tour3d")) items.push({ description: "Zillow 3D Tour + Floor Plan", amount: prices.zillow3d });
  }
  if (has("drone")) items.push({ description: "Drone", amount: prices.drone });
  if (has("video")) items.push({ description: "Walkthrough video", amount: prices.video });
  return items;
}

/** Line items for what they picked: the market's packages when it has a menu, else the original bundle logic. */
export function bookingQuote(services: BookingService[], prices: PortfolioPrices, menu: PricingMenu | null): BookingQuoteLine[] {
  const offered = offeredBookingServices(prices, menu);
  const picked = services.filter((s) => offered.includes(s));
  if (!menu) return bookingLineItemsFor(picked, prices);
  return quoteServices(prices, menu, picked.map(bookingToMenuService))?.lines ?? [];
}

const menuToBookingService = (s: MenuService): BookingService => (s === "zillow3d" ? "tour3d" : s);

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
  const packages: BookingPackageOption[] = [photosPackage];
  if (menu) {
    for (const pkg of resolveMenu(prices, menu)?.packages ?? []) {
      if (pkg.includes.length === 1 && pkg.includes[0] === "photos") continue;
      packages.push({
        key: pkg.key,
        name: pkg.name,
        price: pkg.price,
        includes: pkg.includes.map(menuToBookingService),
        partsTotal: pkg.partsTotal,
        ...(pkg.tagline !== undefined ? { tagline: pkg.tagline } : {}),
        ...(pkg.featured !== undefined ? { featured: pkg.featured } : {}),
      });
    }
  } else {
    if (prices.listingPackage > 0 && prices.zillow3d > 0) {
      packages.push({
        key: "listing",
        name: "Listing Package",
        price: prices.listingPackage,
        includes: ["photos", "tour3d"],
        partsTotal: prices.photo + prices.zillow3d,
      });
    }
    if (prices.bundle > 0 && prices.drone > 0 && prices.video > 0) {
      packages.push({
        key: "bundle",
        name: "Photo + Video + Drone",
        price: prices.bundle,
        includes: ["photos", "drone", "video"],
        partsTotal: prices.photo + prices.drone + prices.video,
        featured: true,
      });
    }
  }
  const sortedPackages = [photosPackage, ...packages.slice(1).sort((a, b) => a.price - b.price)];

  const offered = offeredBookingServices(prices, menu);
  const popularKey: BookingAddOnKey | null = offered.includes("tour3d") ? "tour3d" : offered.includes("drone") ? "drone" : null;
  const addOns: BookingAddOnOption[] = [];
  for (const key of ["drone", "floorPlan", "tour3d", "reel", "video"] as const) {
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
  if (prices.socialVideo > 0) {
    addOns.push({ key: "socialVideo", name: "Social video", price: prices.socialVideo, note: ADD_ON_NOTES.socialVideo });
  }
  if (prices.flyers > 0) {
    addOns.push({
      key: "flyers",
      name: "Printed flyers",
      price: prices.flyers,
      note: ADD_ON_NOTES.flyers,
      quantities: flyerTiers(prices),
    });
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

export function quoteBooking(
  menu: BookingMenu,
  packageKey: string,
  addOns: readonly string[],
  flyerQuantity: number = DEFAULT_FLYER_QUANTITY,
): BookingQuote {
  const included = (menu.included ?? []).map((i) => ({ name: i.name, note: i.note }));
  const pickedPackage =
    menu.packages.find((p) => p.key === packageKey) ??
    menu.packages.find((p) => p.key === "photos") ??
    menu.packages[0];
  if (!pickedPackage) return { lines: [], included, total: 0, services: [] };

  const offeredAddOns = new Set(menu.addOns.map((a) => a.key));
  const picked = new Set<BookingService>(pickedPackage.includes);
  for (const key of addOns) {
    if (!offeredAddOns.has(key as BookingAddOnKey)) continue;
    if ((BOOKING_SERVICES as readonly string[]).includes(key)) picked.add(key as BookingService);
  }
  const services = BOOKING_SERVICES.filter((s) => picked.has(s));
  const lines = bookingQuote(services, menu.prices, menu.menu);
  if (offeredAddOns.has("socialVideo") && addOns.includes("socialVideo")) {
    lines.push({ description: addOnLineDescription("socialVideo", "Social video"), amount: menu.prices.socialVideo });
  }
  if (offeredAddOns.has("flyers") && addOns.includes("flyers")) {
    lines.push({ description: addOnLineDescription("flyers", "Printed flyers", flyerQuantity), amount: flyersPrice(menu.prices, flyerQuantity) });
  }
  return { lines, included, total: lines.reduce((t, l) => t + l.amount, 0), services };
}

/**
 * What a booking's page offers under "Add-ons" (2026-12-29): the same
 * menu.addOns the carousel offered, minus what the booking already has
 * (its package's services and the add-ons picked or requested). Once shot,
 * only the add-ons that don't need the shoot (social video, flyers).
 */
export function postBookingAddOns(
  menu: BookingMenu,
  booked: { services: readonly string[]; addOns: readonly string[] },
  shot: boolean,
): BookingAddOnOption[] {
  const has = new Set<string>([...booked.services, ...booked.addOns]);
  if (has.has("tour3d")) has.add("floorPlan");
  return menu.addOns.filter((a) => !has.has(a.key) && (!shot || AFTER_SHOOT_ADD_ONS.includes(a.key)));
}

export function upsellFor(
  menu: BookingMenu,
  packageKey: string,
  addOns: readonly string[],
  flyerQuantity: number = DEFAULT_FLYER_QUANTITY,
): BookingUpsell | null {
  const current = quoteBooking(menu, packageKey, addOns, flyerQuantity);
  const currentPackage =
    menu.packages.find((p) => p.key === packageKey) ??
    menu.packages.find((p) => p.key === "photos") ??
    menu.packages[0];
  if (!currentPackage) return null;
  // Extras that aren't shoot services ride along unchanged into any package.
  const extras = addOns.filter((k) => (AFTER_SHOOT_ADD_ONS as readonly string[]).includes(k));
  let best: { pkg: BookingPackageOption; extra: number; adds: string[] } | null = null;
  for (const pkg of menu.packages) {
    if (pkg.key === currentPackage.key) continue;
    const added = pkg.includes.filter((s) => !current.services.includes(s));
    if (added.length === 0 || !current.services.every((s) => pkg.includes.includes(s))) continue;
    const extra = quoteBooking(menu, pkg.key, extras, flyerQuantity).total - current.total;
    if (extra < 0 || extra > 150) continue;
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
