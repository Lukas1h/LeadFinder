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
 */

/** Booking keys ("tour3d" = Zillow 3D tour + floor plan, MenuService "zillow3d"). */
export const BOOKING_SERVICES = ["photos", "drone", "floorPlan", "tour3d", "reel", "video"] as const;
export type BookingService = (typeof BOOKING_SERVICES)[number];

/** Add-ons are booking services, plus printed flyers (not a shoot service, priced from prices.flyers). */
export type BookingAddOnKey = Exclude<BookingService, "photos"> | "flyers";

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
  price: number;
  /** Small print ("100 printed flyers"). */
  note?: string;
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
  lines: BookingQuoteLine[];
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
      ...(key === popularKey ? { popular: true } : {}),
    });
  }
  if (prices.flyers > 0) {
    addOns.push({
      key: "flyers",
      name: "Printed flyers",
      price: prices.flyers,
      note: "100 flyers, designed for this listing",
    });
  }

  return {
    area,
    marketKey,
    packages: sortedPackages,
    addOns,
    notes: menu?.notes ?? [],
    prices,
    menu,
  };
}

export function quoteBooking(menu: BookingMenu, packageKey: string, addOns: readonly string[]): BookingQuote {
  const pickedPackage =
    menu.packages.find((p) => p.key === packageKey) ??
    menu.packages.find((p) => p.key === "photos") ??
    menu.packages[0];
  if (!pickedPackage) return { lines: [], total: 0, services: [] };

  const offeredAddOns = new Set(menu.addOns.map((a) => a.key));
  const picked = new Set<BookingService>(pickedPackage.includes);
  for (const key of addOns) {
    if (!offeredAddOns.has(key as BookingAddOnKey)) continue;
    if ((BOOKING_SERVICES as readonly string[]).includes(key)) picked.add(key as BookingService);
  }
  const services = BOOKING_SERVICES.filter((s) => picked.has(s));
  const lines = bookingQuote(services, menu.prices, menu.menu);
  if (offeredAddOns.has("flyers") && addOns.includes("flyers")) {
    lines.push({ description: "Printed flyers (100)", amount: menu.prices.flyers });
  }
  return { lines, total: lines.reduce((t, l) => t + l.amount, 0), services };
}

export function upsellFor(menu: BookingMenu, packageKey: string, addOns: readonly string[]): BookingUpsell | null {
  const current = quoteBooking(menu, packageKey, addOns);
  const currentPackage =
    menu.packages.find((p) => p.key === packageKey) ??
    menu.packages.find((p) => p.key === "photos") ??
    menu.packages[0];
  if (!currentPackage) return null;
  const flyersOnly = addOns.includes("flyers") ? ["flyers"] : [];
  let best: { pkg: BookingPackageOption; extra: number; adds: string[] } | null = null;
  for (const pkg of menu.packages) {
    if (pkg.key === currentPackage.key) continue;
    const added = pkg.includes.filter((s) => !current.services.includes(s));
    if (added.length === 0 || !current.services.every((s) => pkg.includes.includes(s))) continue;
    const extra = quoteBooking(menu, pkg.key, flyersOnly).total - current.total;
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
