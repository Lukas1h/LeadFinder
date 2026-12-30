import {
  bookingToMenuService,
  packageChecklist,
  type BookingAddOnKey,
  type BookingMenu,
  type BookingService,
} from "@/lib/bookingMenu";
import { formatPrice, SERVICE_SHORT_LABELS, SOCIAL_KIT } from "@/lib/pricingMenu";

/**
 * The agent pages' pricing (2026-12-30, simplified): agents give the pricing
 * about 18 seconds on a phone, so the visible part is at most three package
 * rows (name, one short "Photos · Drone · Listing reel" line, price), the free
 * social kit line and a quiet "All prices & add-ons" toggle. Everything else
 * (extra packages like Signature, the add-ons, the "Also available" ones and
 * the small print) sits behind that toggle. Visible packages: the first three
 * by price (Photos first); if the featured one isn't among them it replaces
 * the third. Built from the booking flow's BookingMenu (buildBookingMenu), so
 * the page and the booking flow always show the same packages, prices and
 * add-ons. Pure, no db.
 */

export interface OverviewPackage {
  key: string;
  name: string;
  price: number;
  featured: boolean;
  /** Short labels of what it covers, in the checklist order ("Photos", "Drone", "Listing reel"); a one-service package gets its tagline instead. No social kit. */
  includes: string[];
}

export interface OverviewAddOn {
  key: string;
  name: string;
  /** "+$95", "from $99", "+$25 / image". */
  priceText: string;
  popular?: true;
  /** The quiet "Also available" group: listed last, muted. */
  quiet?: true;
}

export interface PricingOverview {
  /** The featured package, else the cheapest one above Photos, else Photos (the Titus amount). */
  hero: OverviewPackage;
  /** Always visible: up to three, cheapest first, Photos first, always including the featured one. */
  packages: OverviewPackage[];
  /** Behind the toggle: the rest, cheapest first. */
  morePackages: OverviewPackage[];
  /** Behind the toggle: add-ons in the menu's order without the social kit, the quiet ones last. */
  addOns: OverviewAddOn[];
  kit: { name: string; note: string };
  notes: string[];
}

const VISIBLE_PACKAGES = 3;

function addOnPriceText(key: BookingAddOnKey, price: number, unit?: string): string {
  if (key === "flyers") return `from ${formatPrice(price)}`;
  if (unit === "per image") return `+${formatPrice(price)} / image`;
  return `+${formatPrice(price)}`;
}

export function pricingOverview(menu: BookingMenu): PricingOverview {
  const order: BookingService[] = packageChecklist(menu);
  const all: OverviewPackage[] = menu.packages.map((p) => ({
    key: p.key,
    name: p.name,
    price: p.price,
    featured: p.featured === true,
    // Photos alone would read "Photos / Photos": a one-service package shows its tagline ("Interior and exterior").
    includes:
      p.includes.length === 1 && p.tagline
        ? [p.tagline]
        : order.filter((s) => p.includes.includes(s)).map((s) => SERVICE_SHORT_LABELS[bookingToMenuService(s)]),
  }));

  const cheapestOther = all
    .filter((p) => p.key !== "photos")
    .reduce<OverviewPackage | undefined>((best, p) => (best === undefined || p.price < best.price ? p : best), undefined);
  const hero = all.find((p) => p.featured) ?? cheapestOther ?? all[0];

  // menu.packages is already cheapest first, Photos first.
  const visible = all.slice(0, VISIBLE_PACKAGES);
  const featured = all.find((p) => p.featured);
  if (featured && !visible.includes(featured) && visible.length === VISIBLE_PACKAGES) visible[VISIBLE_PACKAGES - 1] = featured;
  const morePackages = all.filter((p) => !visible.includes(p));

  const main: OverviewAddOn[] = [];
  const quiet: OverviewAddOn[] = [];
  for (const a of menu.addOns) {
    if (a.key === "socialKit") continue;
    const row: OverviewAddOn = {
      key: a.key,
      name: a.name,
      priceText: addOnPriceText(a.key, a.price, a.unit),
      ...(a.popular === true && a.group !== "more" ? { popular: true as const } : {}),
      ...(a.group === "more" ? { quiet: true as const } : {}),
    };
    (a.group === "more" ? quiet : main).push(row);
  }

  return {
    hero,
    packages: visible,
    morePackages,
    addOns: [...main, ...quiet],
    kit: { name: SOCIAL_KIT.name, note: SOCIAL_KIT.note },
    notes: menu.notes,
  };
}
