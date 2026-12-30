import type { PortfolioPrices } from "@/lib/portfolioPrices";
import {
  addOnPrice,
  checklistServices,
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

/** Per-image add-on counts (virtual twilight / virtual staging). */
export const PER_IMAGE_COUNTS = [1, 2, 3, 4, 5] as const;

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
  /** Quiet add-ons ("Also available"); autoSwitch menus only. */
  group?: "more";
  /** Per-image add-ons (twilight, staging); autoSwitch menus only. */
  perImage?: true;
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
  /** Derived-pricing menus only (2026-12-29 California). */
  autoSwitch?: true;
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

/** The prices the page gets: everything but the Zillow Showcase price, which isn't offered anywhere yet. */
function clientPrices(prices: PortfolioPrices): PortfolioPrices {
  const { showcase: _hidden, ...rest } = prices;
  void _hidden;
  return rest as PortfolioPrices;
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
  const resolved = resolveMenu(prices, menu);
  for (const pkg of resolved?.packages ?? []) {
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

  if (menu?.autoSwitch === true) {
    const addOns: BookingAddOnOption[] = [{ key: "socialKit", name: SOCIAL_KIT.name, price: 0, note: SOCIAL_KIT.note, free: true, defaultOn: true }];
    for (const a of resolved?.addOns ?? []) {
      if (a.key === "photos") continue;
      const key = (a.key === "zillow3d" ? "tour3d" : a.key) as BookingAddOnKey;
      addOns.push({
        key,
        name: a.name,
        price: a.price,
        ...(a.unit ? { unit: a.unit } : {}),
        note: ADD_ON_NOTES[key],
        ...(key === "flyers" ? { quantities: flyerTiers(prices) } : {}),
        ...(a.popular ? { popular: true } : {}),
        ...(a.group === "more" ? { group: "more" as const } : {}),
        ...(key === "twilight" || key === "staging" ? { perImage: true as const } : {}),
      });
    }
    return {
      area,
      marketKey,
      packages: sortedPackages,
      addOns,
      included: [{ ...SOCIAL_KIT }],
      notes: menu.notes,
      prices: clientPrices(prices),
      menu,
      autoSwitch: true,
    };
  }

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
    prices: clientPrices(prices),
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

/** What the agent wants, package-free (autoSwitch markets). */
export interface BookingPick {
  /** Shoot services wanted (BOOKING_SERVICES; photos always in it). */
  services: BookingService[];
  /** Images of virtual twilight / staging, 0 = off. */
  twilight: number;
  staging: number;
  /** Printed flyers run (100..300), 0 = off. */
  flyers: number;
  socialKit: boolean;
}

export interface DerivedQuote extends BookingQuote {
  /** The package billed: a menu package key, or "photos" when billed à la carte. */
  packageKey: string;
  /** "Listing Kit"; à la carte: "Photos", "Photos + floor plan", "Photos + drone + floor plan" (lowercased short labels, MENU_SERVICES order). */
  packageName: string;
  /** Services billed à la carte on top of the package (in BOOKING_SERVICES order). */
  extraServices: BookingService[];
  /** The billed services' à-la-carte prices summed, plus the extras' lines (what it'd cost with no package). */
  alaCarteTotal: number;
  /** alaCarteTotal - total, >= 0. */
  savings: number;
}

/** Photos only, social kit on when the menu has it. */
export function emptyPick(menu: BookingMenu): BookingPick {
  return {
    services: ["photos"],
    twilight: 0,
    staging: 0,
    flyers: 0,
    socialKit: menu.addOns.some((a) => a.key === "socialKit"),
  };
}

const lowerShortLabel = (s: BookingService): string => {
  const label = SERVICE_SHORT_LABELS[bookingToMenuService(s)];
  return label.charAt(0).toLowerCase() + label.slice(1);
};

const perImageCount = (n: number): number => (n > 0 ? Math.min(PER_IMAGE_COUNTS.length, Math.max(1, Math.round(n))) : 0);

/** The cheapest way to bill a pick (autoSwitch markets): quoteServices for the services, then the extras. */
export function bestQuote(menu: BookingMenu, pick: BookingPick): DerivedQuote {
  const prices = menu.prices;
  const q = quoteServices(prices, menu.menu, pick.services.map(bookingToMenuService));
  const packageKey = q?.packageKey ?? "photos";
  const pkg = menu.packages.find((p) => p.key === packageKey);
  const packageIncludes = new Set<BookingService>(pkg?.includes ?? (q?.packageKey ? [] : ["photos"]));
  const offered = new Set(offeredBookingServices(prices));
  const billedSet = new Set<BookingService>([...packageIncludes, ...pick.services]);
  const services = BOOKING_SERVICES.filter((s) => billedSet.has(s) && offered.has(s));
  const extraServices = services.filter((s) => !packageIncludes.has(s));
  const packageName = q?.packageKey && pkg ? pkg.name : ["Photos", ...extraServices.map(lowerShortLabel)].join(" + ");
  const extraLines: BookingQuoteLine[] = [];
  const twilight = perImageCount(pick.twilight);
  const twilightAddOn = menu.addOns.find((a) => a.key === "twilight");
  if (twilight > 0 && twilightAddOn) {
    extraLines.push({ description: `${twilightAddOn.name} (${twilight} ${twilight === 1 ? "image" : "images"})`, amount: twilightAddOn.price * twilight });
  }
  const staging = perImageCount(pick.staging);
  const stagingAddOn = menu.addOns.find((a) => a.key === "staging");
  if (staging > 0 && stagingAddOn) {
    extraLines.push({ description: `${stagingAddOn.name} (${staging} ${staging === 1 ? "image" : "images"})`, amount: stagingAddOn.price * staging });
  }
  const flyersAddOn = menu.addOns.find((a) => a.key === "flyers");
  if (pick.flyers > 0 && flyersAddOn) {
    const quantity = normalizeFlyerQuantity(pick.flyers);
    extraLines.push({ description: addOnLineDescription("flyers", flyersAddOn.name, quantity), amount: flyersPrice(prices, quantity) });
  }
  const lines = [...(q?.lines ?? []), ...extraLines];
  const total = lines.reduce((t, l) => t + l.amount, 0);
  const alaCarteTotal = services.reduce((t, s) => t + servicePrice(prices, bookingToMenuService(s)), 0) + extraLines.reduce((t, l) => t + l.amount, 0);
  const included = pick.socialKit && menu.addOns.some((a) => a.key === "socialKit") ? [{ name: SOCIAL_KIT.name, note: SOCIAL_KIT.note }] : [];
  return {
    lines,
    included,
    total,
    services,
    packageKey,
    packageName,
    extraServices,
    alaCarteTotal,
    savings: Math.max(0, alaCarteTotal - total),
  };
}

/** Package keys retired from Sacramento / Southern California (2026-12-29) and Portland / Coast (2026-12-30), with what they contained. */
export const LEGACY_PACKAGE_INCLUDES: Record<string, BookingService[]> = {
  "photos-drone": ["photos", "drone"],
  listing: ["photos", "drone", "floorPlan"],
  showcase: ["photos", "drone", "tour3d"],
  social: ["photos", "floorPlan", "reel"],
};

/** A saved/submitted booking (packageKey + addOns + counts) as a pick; old keys map via LEGACY_PACKAGE_INCLUDES. */
export function pickFromBooking(
  menu: BookingMenu,
  packageKey: string | null,
  addOns: readonly string[],
  counts: { flyerQuantity?: number | null; twilight?: number | null; staging?: number | null },
): BookingPick {
  const keys = new Set<BookingAddOnKey>();
  for (const raw of addOns) {
    const key = normalizeAddOnKey(raw);
    if (key) keys.add(key);
  }
  const pkg = packageKey ? menu.packages.find((p) => p.key === packageKey) : undefined;
  const base = pkg?.includes ?? (packageKey ? LEGACY_PACKAGE_INCLUDES[packageKey] : undefined) ?? ["photos"];
  const offered = new Set(offeredBookingServices(menu.prices));
  const services = new Set<BookingService>(base);
  for (const key of keys) {
    if ((BOOKING_SERVICES as readonly string[]).includes(key) && offered.has(key as BookingService)) services.add(key as BookingService);
  }
  return {
    services: BOOKING_SERVICES.filter((s) => services.has(s)),
    twilight: keys.has("twilight") ? counts.twilight ?? 1 : 0,
    staging: keys.has("staging") ? counts.staging ?? 1 : 0,
    flyers: keys.has("flyers") ? normalizeFlyerQuantity(counts.flyerQuantity) : 0,
    socialKit: keys.has("socialKit"),
  };
}

/** Pick with one add-on toggled (raw, not normalized). twilight/staging on = 1 image, flyers on = 100. */
export function togglePick(pick: BookingPick, key: BookingAddOnKey, on: boolean): BookingPick {
  if (key === "socialKit") return { ...pick, socialKit: on };
  if (key === "twilight") return { ...pick, twilight: on ? 1 : 0 };
  if (key === "staging") return { ...pick, staging: on ? 1 : 0 };
  if (key === "flyers") return { ...pick, flyers: on ? DEFAULT_FLYER_QUANTITY : 0 };
  const services = new Set<BookingService>(pick.services);
  if (on) services.add(key);
  else services.delete(key);
  return { ...pick, services: BOOKING_SERVICES.filter((s) => services.has(s)) };
}

/** The pick's services replaced by what bestQuote bills (Photos + reel becomes photos + floor plan + reel). */
export function normalizePick(menu: BookingMenu, pick: BookingPick): BookingPick {
  return { ...pick, services: bestQuote(menu, pick).services };
}

/** Tapping a package card: services = that package's includes, extras kept. */
export function packagePick(menu: BookingMenu, pick: BookingPick, packageKey: string): BookingPick {
  const pkg = pickPackage(menu, packageKey);
  return { ...pick, services: [...(pkg?.includes ?? ["photos"])] };
}

export interface AddOnRow {
  key: BookingAddOnKey;
  on: boolean;
  /** On and billed inside the package (no line of its own): the "Included" pill. */
  included: boolean;
  /** Total after toggling this row minus the total now (always toggles 1 image / 100 flyers when turning on; removes all when turning off). */
  delta: number;
  /** On, included, and turning it off wouldn't lower the total: the switch is disabled ("Included. Removing it wouldn't lower your price"). */
  locked: boolean;
  /** Toggling it changes the billed package: the name after (DerivedQuote.packageName), else null. */
  switchesTo: string | null;
  /** Turning it on bills exactly a package's contents, nothing extra: "completes Listing Kit". */
  completes: boolean;
  /** Turning it on: services the new package adds beyond the pick, lowercase short labels ("floor plan"). */
  adds: string[];
}

const pickHas = (pick: BookingPick, key: BookingAddOnKey): boolean => {
  if (key === "twilight") return pick.twilight > 0;
  if (key === "staging") return pick.staging > 0;
  if (key === "flyers") return pick.flyers > 0;
  if (key === "socialKit") return pick.socialKit;
  return pick.services.includes(key);
};

/** One row per add-on except socialKit, in menu.addOns order; never filtered, so rows never move or vanish. */
export function addOnRows(menu: BookingMenu, pick: BookingPick): AddOnRow[] {
  const before = normalizePick(menu, pick);
  const beforeQuote = bestQuote(menu, before);
  const beforePkg = menu.packages.find((p) => p.key === beforeQuote.packageKey);
  const beforeIncluded = new Set<BookingService>(beforePkg?.includes ?? (beforeQuote.packageKey === "photos" ? ["photos"] : []));
  const offered = new Set(offeredBookingServices(menu.prices));
  const rows: AddOnRow[] = [];
  for (const addOn of menu.addOns) {
    if (addOn.key === "socialKit") continue;
    const key = addOn.key;
    const on = pickHas(before, key);
    const included = on && key !== "twilight" && key !== "staging" && key !== "flyers" && beforeIncluded.has(key);
    const toggled = togglePick(before, key, !on);
    const toggledQuote = bestQuote(menu, toggled);
    const delta = toggledQuote.total - beforeQuote.total;
    const locked = on && included && delta >= 0;
    const switchesTo = toggledQuote.packageKey !== beforeQuote.packageKey ? toggledQuote.packageName : null;
    let completes = false;
    let adds: string[] = [];
    if (!on && switchesTo !== null) {
      const toggledPkg = menu.packages.find((p) => p.key === toggledQuote.packageKey);
      if (toggledPkg && toggledPkg.key !== "photos") {
        const wanted = new Set(toggled.services.filter((s) => offered.has(s)));
        const pkgIncludes = new Set<BookingService>(toggledPkg.includes);
        completes = wanted.size === pkgIncludes.size && [...wanted].every((s) => pkgIncludes.has(s));
        if (!completes) adds = toggledPkg.includes.filter((s) => !wanted.has(s)).map(lowerShortLabel);
      }
    }
    rows.push({ key, on, included, delta, locked, switchesTo, completes, adds });
  }
  return rows;
}

/**
 * The note under a tapped row when the billed package changed, else null.
 * before = the normalized pick, after = togglePick(before, ...) (raw).
 * Added a service: "Switched to Listing Kit: floor plan included, $45 less." /
 *   "Switched to Listing Kit: same items, $70 less." — $ less = à la carte of the
 *   wanted services (after) minus the new total.
 * Removed a service: "Switched to Photos + floor plan, $25 less." — $ less = old total minus new total.
 */
export function switchNote(menu: BookingMenu, before: BookingPick, after: BookingPick): string | null {
  const beforeQuote = bestQuote(menu, before);
  const afterQuote = bestQuote(menu, after);
  if (beforeQuote.packageKey === afterQuote.packageKey) return null;
  const offered = new Set(offeredBookingServices(menu.prices));
  const beforeServices = before.services.filter((s) => offered.has(s));
  const afterServices = after.services.filter((s) => offered.has(s));
  const added = afterServices.some((s) => !beforeServices.includes(s));
  const removed = beforeServices.some((s) => !afterServices.includes(s));
  if (added) {
    const wanted = new Set(afterServices);
    const afterPkg = menu.packages.find((p) => p.key === afterQuote.packageKey);
    const addedByPackage = afterPkg ? afterPkg.includes.filter((s) => !wanted.has(s)) : [];
    const alaCarteWanted = afterServices.reduce((t, s) => t + servicePrice(menu.prices, bookingToMenuService(s)), 0);
    const less = alaCarteWanted - afterQuote.total;
    const included = addedByPackage.length ? `${addedByPackage.map(lowerShortLabel).join(", ")} included` : "same items";
    return `Switched to ${afterQuote.packageName}: ${included}, $${less} less.`;
  }
  if (removed) {
    const less = beforeQuote.total - afterQuote.total;
    return `Switched to ${afterQuote.packageName}, $${less} less.`;
  }
  return null;
}

/** The add-ons pane's strip: one segment per package (photos first), the billed one current; extra = "+ floor plan" / "+ drone + floor plan" when services are billed à la carte on top, else null. */
export function packageStrip(menu: BookingMenu, quote: DerivedQuote): { segments: { key: string; name: string; price: number; current: boolean }[]; extra: string | null } {
  return {
    segments: menu.packages.map((p) => ({ key: p.key, name: p.name, price: p.price, current: p.key === quote.packageKey })),
    extra: quote.extraServices.length ? `+ ${quote.extraServices.map(lowerShortLabel).join(" + ")}` : null,
  };
}

/** Card rows for every package: CHECKLIST_ORDER services any package includes (booking keys). */
export function packageChecklist(menu: BookingMenu): BookingService[] {
  return checklistServices(menu.packages.map((p) => ({ includes: p.includes.map(bookingToMenuService) }))).map(menuToBookingService);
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
