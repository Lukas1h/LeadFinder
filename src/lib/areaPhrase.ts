import { stateName, UNASSIGNED, type Market, type MarketIndex, type MarketMessageContext, type MarketPlace } from "@/lib/markets";

// Shared by the AI drafts (draftMessage.ts) and the {{area}} template
// placeholder (messageTemplate.ts), so a template and an AI draft always
// describe the same city the same way.

// How Lukas says where he works, per city — his own wording (2026-10-04):
// Portland metro is "in the Portland area"; Salem metro, where he's done
// work, is "here in the Salem area"; Roseburg, Eugene and Springfield get
// "here in" the city itself (Springfield since 2026-12-07 says "here in the
// Eugene area", Vancouver "in the Vancouver area"), and their smaller neighbors "here in the
// Roseburg/Eugene area"; the Oregon coast is "here around the coast". Medford
// is a regular area for him too. Anywhere else is "in the {City} area".
const HAND_WRITTEN_PHRASES: [string, string[]][] = [
  ["in the Portland area", [
    "portland", "beaverton", "hillsboro", "gresham", "lake oswego", "tigard", "tualatin", "west linn",
    "oregon city", "milwaukie", "happy valley", "clackamas", "wilsonville", "sherwood", "troutdale",
    "fairview", "wood village", "gladstone", "cornelius", "forest grove", "north plains", "damascus",
    "sandy", "boring", "canby", "estacada", "scappoose", "st. helens", "st helens", "newberg", "aloha",
    "king city", "durham", "oak grove", "jennings lodge", "west slope", "raleigh hills", "garden home",
    "camas", "washougal", "battle ground", "ridgefield",
  ]],
  ["in the Vancouver area", ["vancouver"]],
  ["here in the Salem area", [
    "salem", "keizer", "turner", "aumsville", "stayton", "sublimity", "silverton", "mount angel",
    "woodburn", "monmouth", "independence", "dallas", "jefferson", "gervais", "brooks", "mill city",
    "scio", "hubbard", "aurora", "donald", "st. paul", "st paul",
  ]],
  ["here in Roseburg", ["roseburg"]],
  ["here in the Roseburg area", [
    "winston", "sutherlin", "myrtle creek", "canyonville", "oakland", "drain", "elkton", "glide",
    "tenmile", "green", "lookingglass", "days creek", "riddle", "winchester", "umpqua", "dillard",
  ]],
  ["here in Eugene", ["eugene"]],
  ["here in the Eugene area", [
    "springfield", "cottage grove", "creswell", "pleasant hill", "junction city", "coburg", "veneta", "lowell",
    "oakridge", "marcola", "harrisburg", "dexter", "elmira",
  ]],
  ["here around the coast", [
    "coos bay", "north bend", "lakeside", "reedsport", "winchester bay", "charleston", "bandon",
    "coquille", "myrtle point", "port orford", "langlois", "gold beach", "brookings", "florence",
    "dunes city", "yachats", "waldport", "seal rock", "newport", "toledo", "siletz", "otter rock",
    "depoe bay", "gleneden beach", "lincoln city", "otis", "neskowin", "pacific city", "cloverdale",
    "tillamook", "netarts", "oceanside", "bay city", "garibaldi", "rockaway beach", "wheeler",
    "nehalem", "manzanita", "arch cape", "cannon beach", "tolovana park", "seaside", "gearhart",
    "warrenton", "hammond", "astoria",
  ]],
  ["here in the Medford area", [
    "medford", "ashland", "central point", "phoenix", "talent", "white city", "eagle point",
    "jacksonville", "gold hill", "rogue river", "shady cove", "butte falls", "grants pass",
  ]],
];

// Towns whose wording beats even their shooter market's (Lukas, 2026-12-07):
// Vancouver sits in the Portland market but says "in the Vancouver area";
// Springfield says "here in the Eugene area". Keyed "city|state".
const CITY_OVERRIDES: Record<string, string> = {
  "vancouver|WA": "in the Vancouver area",
  "springfield|OR": "here in the Eugene area",
};

function cityOverride(city: string | null | undefined, state?: string | null): string | null {
  const name = city?.trim().toLowerCase();
  if (!name) return null;
  const st = state?.trim().toUpperCase();
  for (const [k, phrase] of Object.entries(CITY_OVERRIDES)) {
    const [c, s] = k.split("|");
    if (c === name && (!st || st === s)) return phrase;
  }
  return null;
}

// Shooter markets' own wording (the markets table, via a MarketIndex) wins
// over this list when one is passed; without one (client previews) this list
// is all there is, which is why Portland keeps its hand-written towns.
const AREA_PHRASES = HAND_WRITTEN_PHRASES;

/** "in the Portland area", "here in Roseburg", "in the Bend area", … — null only with no city at all. */
export function areaPhrase(city: string | null | undefined, mk?: MarketIndex | null, state?: string | null): string | null {
  const name = city?.trim();
  if (!name) return null;
  const key = name.toLowerCase();
  const fixed = cityOverride(name, state);
  if (fixed) return fixed;
  const own = mk?.shooterAreaPhrase(key, state);
  if (own) return own;
  return AREA_PHRASES.find(([, cities]) => cities.includes(key))?.[0] ?? `in the ${name} area`;
}

/**
 * {{area}} for a place: its shooter market's own wording when it's in one —
 * by town or by geocode, so a town outside the market's list but inside its
 * radius (Winters → Sacramento) still says "in the Sacramento area" — else
 * areaPhrase. `market` overrides the place's own market, as in
 * marketMessageContext.
 */
export function placeAreaPhrase(
  place: MarketPlace,
  mk?: MarketIndex | null,
  market?: Market | null
): string | null {
  const fixed = cityOverride(place.city, place.state);
  if (fixed) return fixed;
  const own = mk ? mk.get(market ?? mk.marketFor(place))?.areaPhrase : null;
  return own ?? areaPhrase(place.city, mk, place.state);
}

/**
 * The towns {{recentWork}} (lib/recentWork.ts) treats as "near" this city —
 * the same grouping {{area}} describes, lowercased for matching. A city with
 * no group of its own (most small towns) is just itself, so an exact-city
 * match still works.
 */
export function citiesNear(city: string | null | undefined, mk?: MarketIndex | null): string[] {
  const name = city?.trim().toLowerCase();
  if (!name) return [];
  const own = mk?.shooterCitiesNear(name);
  if (own) return own;
  const group = AREA_PHRASES.find(([, cities]) => cities.includes(name));
  return group ? group[1] : [name];
}

/**
 * What a message sent about a place needs from its market: the {{area}}
 * wording, the prices for {{photoPrice}} and friends, and whether "most of
 * the state" is true there. `market` overrides the place's own market (a
 * quick action's market is its send's listing's, else the agent's).
 */
export function marketMessageContext(
  mk: MarketIndex,
  place: { city: string | null; state?: string | null },
  market?: Market | null
): MarketMessageContext {
  const key = market ?? mk.marketFor(place);
  const m = mk.get(key);
  const state = m?.state ?? (place.state?.trim() || "OR");
  return {
    areaPhrase: cityOverride(place.city, place.state) ?? m?.areaPhrase ?? areaPhrase(place.city, mk, place.state),
    prices: mk.prices(key),
    stateName: stateName(state),
    coversState: key !== UNASSIGNED && state.toUpperCase() === "OR",
  };
}
