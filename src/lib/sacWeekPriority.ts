// Sacramento push, week of 2026-11-30 (Lukas): on the Sacramento tab, lead
// with $400–800k listings in the suburbs (Carmichael, Lincoln, Rocklin,
// Roseville), and push $800k+ and Sacramento proper / Elk Grove to the bottom
// of each section. Ends after Saturday 2026-12-05 (Pacific); after that the
// tab sorts as usual and this file can go.

export const SAC_WEEK_MARKET = "sacramento";
/** Sunday 2026-12-06 00:00 Pacific. */
const ENDS_AT = Date.parse("2026-12-06T08:00:00Z");

const SUBURBS = new Set(["carmichael", "lincoln", "rocklin", "roseville"]);
const BOTTOM_CITIES = new Set(["sacramento", "elk grove"]);

export function sacWeekActive(market: string | null | undefined, now = Date.now()): boolean {
  return market === SAC_WEEK_MARKET && now < ENDS_AT;
}

/**
 * 0 = $400–800k in a suburb, 1 = one of the two, 2 = neither, 3 = bottom
 * ($800k+, or Sacramento proper / Elk Grove). Lower sorts first.
 */
export function sacWeekTier(listing: { price: number | null; city: string | null }): number {
  const city = (listing.city ?? "").trim().toLowerCase();
  const price = listing.price;
  if ((price != null && price >= 800_000) || BOTTOM_CITIES.has(city)) return 3;
  const inRange = price != null && price >= 400_000 && price < 800_000;
  const suburb = SUBURBS.has(city);
  return inRange && suburb ? 0 : inRange || suburb ? 1 : 2;
}

/** Splits `items` into tiers (stable), runs `order` on each tier, and concatenates them best tier first. */
export function bySacWeekTier<T>(
  items: T[],
  placeOf: (item: T) => { price: number | null; city: string | null },
  order: (tier: T[]) => T[]
): T[] {
  const tiers: T[][] = [[], [], [], []];
  for (const item of items) tiers[sacWeekTier(placeOf(item))].push(item);
  return tiers.flatMap((t) => order(t));
}
