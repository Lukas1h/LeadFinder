import {
  addOnPriceFor,
  bookingToMenuService,
  packageChecklist,
  type BookingAddOnKey,
  type BookingMenu,
  type BookingPackageOption,
  type BookingService,
} from "@/lib/bookingMenu";
import { formatPrice, SERVICE_SHORT_LABELS, SOCIAL_KIT } from "@/lib/pricingMenu";

/**
 * The agent pages' pricing overview (2026-12-30): the featured package as the
 * hero, every package as a compact comparison row with the same checklist in
 * the same order, then the add-ons in the market's order. Built from the
 * booking flow's BookingMenu (buildBookingMenu), so the page and the booking
 * flow always show the same packages, prices and add-ons. Pure, no db.
 */

/** One checklist row; every package has the same rows in the same order. */
export interface OverviewCheck {
  /** A BookingService ("photos", "tour3d", …) or "socialKit". */
  key: string;
  /** Short label ("Floor plan", "Social kit"). */
  label: string;
  has: boolean;
  /** The social kit row: included, $0. */
  free?: true;
}

export interface OverviewPackage {
  key: string;
  name: string;
  price: number;
  tagline?: string;
  /** partsTotal - price when > 0, else 0. */
  save: number;
  featured: boolean;
  checklist: OverviewCheck[];
}

export interface OverviewAddOn {
  key: string;
  name: string;
  /** "+$95", "from $99", "+$25 / image". */
  priceText: string;
  popular?: true;
  /** A package that prices it differently: "+$99 on the Social Package". */
  packageNote?: string;
}

export interface PricingOverview {
  /** The featured package, else the cheapest one above Photos, else Photos. */
  hero: OverviewPackage;
  /** Every package, cheapest first, Photos first (menu.packages order). Includes the hero. */
  packages: OverviewPackage[];
  /** Add-ons in the menu's order without the social kit; `more` = the quiet "Also available" group. */
  addOns: OverviewAddOn[];
  more: OverviewAddOn[];
  kit: { name: string; note: string };
  notes: string[];
}

const hasSocialKit = (menu: BookingMenu): boolean => menu.addOns.some((a) => a.key === "socialKit");

/** The checklist keys in display order: packageChecklist's, with "socialKit" right after "photos". */
function checklistKeys(menu: BookingMenu): string[] {
  const services: string[] = packageChecklist(menu);
  const keys: string[] = [];
  for (const key of services) {
    keys.push(key);
    if (key === "photos" && hasSocialKit(menu)) keys.push("socialKit");
  }
  return keys;
}

function checkRow(menu: BookingMenu, key: string, pkg: BookingPackageOption): OverviewCheck {
  if (key === "socialKit") return { key, label: "Social kit", has: true, free: true };
  const service = key as BookingService;
  return {
    key,
    label: SERVICE_SHORT_LABELS[bookingToMenuService(service)],
    has: pkg.includes.includes(service),
  };
}

function addOnPriceText(key: BookingAddOnKey, price: number, unit?: string): string {
  if (key === "flyers") return `from ${formatPrice(price)}`;
  if (unit === "per image") return `+${formatPrice(price)} / image`;
  return `+${formatPrice(price)}`;
}

export function pricingOverview(menu: BookingMenu): PricingOverview {
  const keys = checklistKeys(menu);
  const packages: OverviewPackage[] = menu.packages.map((p) => ({
    key: p.key,
    name: p.name,
    price: p.price,
    ...(p.tagline !== undefined ? { tagline: p.tagline } : {}),
    save: Math.max(0, p.partsTotal - p.price),
    featured: p.featured === true,
    checklist: keys.map((key) => checkRow(menu, key, p)),
  }));

  const nonPhotos = packages.filter((p) => p.key !== "photos");
  const cheapestOther = nonPhotos.reduce<OverviewPackage | undefined>(
    (best, p) => (best === undefined || p.price < best.price ? p : best),
    undefined
  );
  const hero = packages.find((p) => p.featured) ?? cheapestOther ?? packages[0];

  const addOns: OverviewAddOn[] = [];
  const more: OverviewAddOn[] = [];
  for (const a of menu.addOns) {
    if (a.key === "socialKit") continue;
    const isService = a.key !== "flyers" && a.key !== "twilight" && a.key !== "staging";
    let packageNote: string | undefined;
    if (isService) {
      for (const p of menu.packages) {
        if (p.includes.includes(a.key as BookingService)) continue;
        const v = addOnPriceFor(menu, p.key, a.key);
        if (v !== a.price) {
          packageNote = `+${formatPrice(v)} on the ${p.name}`;
          break;
        }
      }
    }
    const row: OverviewAddOn = {
      key: a.key,
      name: a.name,
      priceText: addOnPriceText(a.key, a.price, a.unit),
      ...(a.popular === true ? { popular: true as const } : {}),
      ...(packageNote !== undefined ? { packageNote } : {}),
    };
    if (a.group === "more") more.push(row);
    else addOns.push(row);
  }

  return {
    hero,
    packages,
    addOns,
    more,
    kit: { name: SOCIAL_KIT.name, note: SOCIAL_KIT.note },
    notes: menu.notes,
  };
}
