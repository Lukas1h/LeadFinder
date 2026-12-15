import { cache } from "react";
import type { PortfolioContent, PortfolioListing } from "@/db/schema";
import { templateForArea } from "@/app/portfolio-links/actions";
import { finishedJobs } from "@/lib/portfolioJobs";
import { getMarkets } from "@/lib/marketsData";
import { stateName, type MarketDef } from "@/lib/markets";

/**
 * Public area pages (Lukas, 2026-11-29): one per area Hahn Media serves, at
 * lukashahn.media/<slug> for search. Each is the agent page exactly as a
 * portfolio link for that area would be built (its area template's video,
 * lead photo, prices and badges; the market's footer, phone, shooter photos),
 * with no agent on it and its listings picked fresh: Lukas's newest finished
 * jobs in the area's towns, topped up with the template's own picks.
 *
 * Served by src/app/area/[slug] (photos and vCard under /api/area/[slug]);
 * the main site (lukashahnart repo) forwards each slug and lists them in its
 * sitemap and Service Areas section, so a new entry here needs one there too.
 */
export type AreaPage = {
  slug: string;
  /** The page's area as a portfolio link would carry it: the hero's "in {area}". */
  area: string;
  /** A town the area template covers (templateForArea); null = no template. */
  templateTown: string | null;
  /** <title>, also the og:title. */
  title: string;
  description: string;
  /** Shown in the footer and the structured data; also which jobs count as local. */
  towns: string[];
  /** schema.org areaServed state per town list ("Oregon", "Washington"…). */
  region: string;
  /** The page's own words under the headline, so no two area pages read the same to search. */
  intro: string;
  /** Short name for the links between area pages ("Portland"). */
  label: string;
};

export const AREA_PAGES: AreaPage[] = [
  {
    slug: "portland",
    label: "Portland",
    intro:
      "Listing photos, walkthrough video and drone for agents across the Portland metro, from Beaverton and Lake Oswego to Gresham, plus Vancouver and Camas in Southwest Washington. Usually shot the same or next day, edited by hand and delivered the next morning.",
    area: "the Portland area",
    templateTown: "portland",
    title: "Real Estate Photography & Video in Portland, OR & Vancouver, WA | Hahn Media",
    description:
      "Real estate photography, walkthrough video, drone and floor plans for listing agents across the Portland metro and Southwest Washington. Photos the next morning.",
    towns: ["Portland", "Beaverton", "Hillsboro", "Lake Oswego", "Tigard", "Tualatin", "West Linn", "Oregon City", "Happy Valley", "Gresham", "Wilsonville", "Milwaukie", "Sherwood", "Newberg", "Vancouver, WA", "Camas, WA"],
    region: "Oregon",
  },
  {
    slug: "eugene",
    label: "Eugene",
    intro:
      "Real estate photography and cinematic video for agents in Eugene, Springfield and the rest of Lane County, from the South Hills to Junction City and Cottage Grove. Featured in the Eugene Tour of Homes, with photos delivered the next morning.",
    area: "Eugene",
    templateTown: "eugene",
    title: "Real Estate Photography & Video in Eugene & Springfield, Oregon | Hahn Media",
    description:
      "Real estate photography, cinematic walkthrough video, drone and floor plans for agents in Eugene, Springfield and Lane County. Featured in the Eugene Tour of Homes.",
    towns: ["Eugene", "Springfield", "Creswell", "Junction City", "Veneta", "Cottage Grove", "Pleasant Hill"],
    region: "Oregon",
  },
  {
    slug: "salem",
    label: "Salem",
    intro:
      "Photos, walkthrough video and drone for listing agents in Salem, Keizer, Corvallis, Albany and the Mid-Willamette Valley. Booked fast, edited by hand, and delivered the next morning so your listing goes live on time.",
    area: "Salem",
    templateTown: "salem",
    title: "Real Estate Photography & Video in Salem, Corvallis & Albany, Oregon | Hahn Media",
    description:
      "Real estate photography, walkthrough video, drone and floor plans for agents in Salem, Keizer, Corvallis, Albany and the Mid-Willamette Valley.",
    towns: ["Salem", "Keizer", "Corvallis", "Albany", "Monmouth", "Independence", "Lebanon", "Dallas", "Philomath"],
    region: "Oregon",
  },
  {
    slug: "roseburg",
    label: "Roseburg",
    intro:
      "Hahn Media is based in Douglas County. Real estate photography, cinematic video and drone for agents in Roseburg, Sutherlin, Winston, Myrtle Creek and Canyonville, often shot the same day you call.",
    area: "Roseburg",
    templateTown: "roseburg",
    title: "Real Estate Photography & Video in Roseburg & Douglas County, Oregon | Hahn Media",
    description:
      "Real estate photography, cinematic walkthrough video, drone and floor plans for agents in Roseburg, Sutherlin, Winston, Myrtle Creek and Douglas County.",
    towns: ["Roseburg", "Sutherlin", "Winston", "Myrtle Creek", "Green", "Oakland", "Canyonville"],
    region: "Oregon",
  },
  {
    slug: "medford",
    label: "Southern Oregon",
    intro:
      "Real estate photos, walkthrough video and drone for agents in Medford, Grants Pass, Ashland and across the Rogue Valley, out to Klamath Falls. Hand-edited, no AI, and delivered the next morning.",
    area: "Southern Oregon",
    templateTown: "medford",
    title: "Real Estate Photography & Video in Medford, Grants Pass & Ashland, Oregon | Hahn Media",
    description:
      "Real estate photography, walkthrough video, drone and floor plans for agents in Medford, Grants Pass, Ashland and across Southern Oregon.",
    towns: ["Medford", "Grants Pass", "Ashland", "Central Point", "Eagle Point", "Jacksonville", "Rogue River", "Talent", "Phoenix", "Klamath Falls"],
    region: "Oregon",
  },
  {
    slug: "oregon-coast",
    label: "Oregon Coast",
    intro:
      "Listing photography, video and drone for agents on the Oregon Coast, from Manzanita and Tillamook to Pacific City, Lincoln City, Newport and Yachats. Ocean views, aerials and twilight shots that make a coastal listing stand out.",
    area: "the Oregon Coast",
    templateTown: "the oregon coast",
    title: "Real Estate Photography & Video on the Oregon Coast | Hahn Media",
    description:
      "Real estate photography, walkthrough video, drone and floor plans for agents on the Oregon Coast: Tillamook, Lincoln City, Newport, Pacific City, Manzanita and more.",
    towns: ["Lincoln City", "Newport", "Depoe Bay", "Waldport", "Yachats", "Tillamook", "Pacific City", "Manzanita", "Rockaway Beach", "Nehalem", "Neskowin"],
    region: "Oregon",
  },
  {
    slug: "sacramento",
    label: "Sacramento",
    intro:
      "Real estate photography, walkthrough video and drone for listing agents in Sacramento, Roseville, Folsom, Elk Grove and the surrounding area. Usually scheduled the same or next day, with hand-edited photos the next morning.",
    area: "the Sacramento area",
    templateTown: "sacramento",
    title: "Real Estate Photography & Video in Sacramento, CA | Hahn Media",
    description:
      "Real estate photography, walkthrough video, drone and floor plans for listing agents in Sacramento, Roseville, Folsom, Elk Grove and the greater Sacramento area.",
    towns: ["Sacramento", "Roseville", "Folsom", "Elk Grove", "Rocklin", "Citrus Heights", "Rancho Cordova", "Davis", "El Dorado Hills"],
    region: "California",
  },
  {
    // The Inland Empire market (labelled "Southern California" in the markets
    // table, whose area_page carries the same words; the constant fills
    // area/label/templateTown there and stands alone if the slug ever clears).
    slug: "inland-empire",
    label: "Southern California",
    intro:
      "Real estate photography, walkthrough video and drone for listing agents in Riverside, San Bernardino, Corona, Ontario and Temecula. Usually scheduled the same or next day, with hand-edited photos the next morning.",
    area: "Southern California",
    templateTown: "riverside",
    title: "Real Estate Photography & Video in Southern California | Hahn Media",
    description:
      "Real estate photography, walkthrough video, drone and floor plans for listing agents in Riverside, San Bernardino, Ontario, Rancho Cucamonga, Temecula and surrounding Southern California.",
    towns: ["Riverside", "San Bernardino", "Ontario", "Rancho Cucamonga", "Corona", "Temecula", "Murrieta", "Moreno Valley", "Redlands"],
    region: "California",
  },
  // City pages for the Inland Empire's own sub-areas (each town's {{area}}
  // phrase group in the market's town_phrases), 2026-12-14. Every templateTown
  // is a town in the Inland Empire template, so each page carries that
  // template's prices, video and badges.
  {
    slug: "riverside",
    label: "Riverside",
    intro:
      "Listing photos, walkthrough video and drone for agents in Riverside, Corona, Moreno Valley and Jurupa Valley — the heart of the Inland Empire. Usually shot the same or next day, edited by hand and delivered the next morning.",
    area: "the Riverside area",
    templateTown: "riverside",
    title: "Real Estate Photography & Video in Riverside, CA | Hahn Media",
    description:
      "Real estate photography, walkthrough video, drone and floor plans for listing agents in Riverside, Corona, Moreno Valley, Jurupa Valley and the surrounding Riverside area.",
    towns: ["Riverside", "Corona", "Moreno Valley", "Jurupa Valley", "Eastvale", "Norco", "Temescal Canyon"],
    region: "California",
  },
  {
    slug: "san-bernardino",
    label: "San Bernardino",
    intro:
      "Real estate photography and walkthrough video for agents in San Bernardino, Redlands, Rialto and Colton, out toward Yucaipa and Beaumont. Booked fast, edited by hand, and delivered the next morning so your listing goes live on time.",
    area: "the San Bernardino area",
    templateTown: "san bernardino",
    title: "Real Estate Photography & Video in San Bernardino, CA | Hahn Media",
    description:
      "Real estate photography, walkthrough video, drone and floor plans for listing agents in San Bernardino, Redlands, Rialto, Colton and the surrounding San Bernardino area.",
    towns: ["San Bernardino", "Redlands", "Rialto", "Colton", "Highland", "Loma Linda", "Yucaipa", "Beaumont"],
    region: "California",
  },
  {
    slug: "ontario",
    label: "Ontario",
    intro:
      "Photos, walkthrough video and drone for listing agents across the northwest Inland Empire — Ontario, Rancho Cucamonga, Chino and Fontana. Usually scheduled the same or next day, with hand-edited photos the next morning.",
    area: "the Ontario area",
    templateTown: "ontario",
    title: "Real Estate Photography & Video in Ontario & Rancho Cucamonga, CA | Hahn Media",
    description:
      "Real estate photography, walkthrough video, drone and floor plans for listing agents in Ontario, Rancho Cucamonga, Chino, Chino Hills and the surrounding Ontario area.",
    towns: ["Ontario", "Rancho Cucamonga", "Chino", "Chino Hills", "Fontana", "Upland", "Montclair", "Alta Loma"],
    region: "California",
  },
  {
    slug: "temecula",
    label: "Temecula",
    intro:
      "Real estate photography, walkthrough video and drone for agents in Temecula, Murrieta, Menifee and Lake Elsinore — from wine-country acreage to the lake communities of southwest Riverside County. Hand-edited, no AI, and delivered the next morning.",
    area: "the Temecula area",
    templateTown: "temecula",
    title: "Real Estate Photography & Video in Temecula & Murrieta, CA | Hahn Media",
    description:
      "Real estate photography, walkthrough video, drone and floor plans for listing agents in Temecula, Murrieta, Menifee, Lake Elsinore and surrounding southwest Riverside County.",
    towns: ["Temecula", "Murrieta", "Menifee", "Lake Elsinore", "Hemet", "Perris", "Wildomar", "San Jacinto", "Canyon Lake"],
    region: "California",
  },
  {
    slug: "palm-springs",
    label: "Palm Springs",
    intro:
      "Listing photography, walkthrough video and drone across the Coachella Valley — Palm Springs, Palm Desert, Rancho Mirage, La Quinta and Indio. Desert light, pools and mountain views shot for the indoor-outdoor lifestyle, with hand-edited photos delivered the next morning.",
    area: "the Palm Springs area",
    templateTown: "palm springs",
    title: "Real Estate Photography & Video in Palm Springs & the Coachella Valley, CA | Hahn Media",
    description:
      "Real estate photography, walkthrough video, drone and floor plans for listing agents in Palm Springs, Palm Desert, Cathedral City, Rancho Mirage, La Quinta, Indio and the Coachella Valley.",
    towns: ["Palm Springs", "Palm Desert", "Cathedral City", "Rancho Mirage", "La Quinta", "Indian Wells", "Indio", "Coachella", "Desert Hot Springs"],
    region: "California",
  },
  {
    slug: "victorville",
    label: "Victorville",
    intro:
      "Real estate photos, walkthrough video and drone for agents in Victorville, Apple Valley and Hesperia, out to Adelanto, Barstow and the rest of the High Desert. Usually shot the same or next day, edited by hand and delivered the next morning.",
    area: "the Victorville area",
    templateTown: "victorville",
    title: "Real Estate Photography & Video in Victorville & the High Desert, CA | Hahn Media",
    description:
      "Real estate photography, walkthrough video, drone and floor plans for listing agents in Victorville, Apple Valley, Hesperia, Adelanto, Barstow and the surrounding High Desert.",
    towns: ["Victorville", "Apple Valley", "Hesperia", "Adelanto", "Barstow", "Phelan", "Oak Hills"],
    region: "California",
  },
];

export function getAreaPage(slug: string): Promise<AreaPage | null> {
  return loadAreaPage(slug);
}

/**
 * The page a market row points at (`markets.area_slug` + `area_page`), with
 * the constant above filling the fields the jsonb doesn't carry (area, label,
 * template town). Null when no market claims the slug.
 */
function areaPageFromMarket(m: MarketDef, fallback: AreaPage | null): AreaPage | null {
  if (!m.areaSlug) return null;
  const p = m.areaPage;
  const label = fallback?.label ?? m.label;
  return {
    slug: m.areaSlug,
    // "in {area}" on the page; the jsonb holds the SEO fields, not this line.
    area: fallback?.area ?? m.portfolioArea ?? `the ${m.label} area`,
    templateTown: fallback?.templateTown ?? m.base?.name.toLowerCase() ?? null,
    title: p?.title ?? fallback?.title ?? `${label} | Hahn Media`,
    description: p?.description ?? fallback?.description ?? "",
    towns:
      p?.towns ??
      fallback?.towns ??
      Object.keys(m.cities).map((t) => t.replace(/\b\w/g, (c) => c.toUpperCase())),
    region: p?.region ?? fallback?.region ?? stateName(m.state),
    intro: p?.intro ?? fallback?.intro ?? "",
    label,
  };
}

async function loadAreaPage(slug: string): Promise<AreaPage | null> {
  const fallback = AREA_PAGES.find((a) => a.slug === slug) ?? null;
  const mk = await getMarkets();
  const row = mk.all.find((m) => m.areaSlug === slug);
  return row ? areaPageFromMarket(row, fallback) : fallback;
}

/**
 * Every area page the site serves: the market rows first (in market order),
 * then any constant page no market has claimed yet. For the footer links and
 * the main site's sitemap.
 */
export async function areaPageLinks(): Promise<AreaPage[]> {
  const mk = await getMarkets();
  const fromRows = mk.all
    .filter((m) => m.areaSlug)
    .map((m) => areaPageFromMarket(m, AREA_PAGES.find((a) => a.slug === m.areaSlug) ?? null))
    .filter((p): p is AreaPage => p != null);
  const claimed = new Set(fromRows.map((p) => p.slug));
  return [...fromRows, ...AREA_PAGES.filter((p) => !claimed.has(p.slug))];
}

/** Same count a portfolio link is prefilled with (portfolio-links/actions.ts). */
const LISTINGS_SHOWN = 3;

/**
 * The page's content: the area template's, as a new link for the area gets
 * it, with its listings re-picked — finished jobs in the area's towns (or the
 * template's towns), newest first, then the template's own picks, then
 * Lukas's newest jobs anywhere, to fill three cards.
 */
export const areaPageContent = cache(async (page: AreaPage): Promise<PortfolioContent> => {
  const template = page.templateTown ? await templateForArea(page.templateTown) : null;
  const t = template?.content;
  const local = new Set([...page.towns.map((x) => x.split(",")[0].trim().toLowerCase()), ...(template?.towns ?? [])]);
  const jobs = await finishedJobs();
  const picked: PortfolioListing[] = [];
  const add = (l: PortfolioListing) => {
    if (picked.length < LISTINGS_SHOWN && !picked.some((p) => p.bookingId === l.bookingId)) picked.push(l);
  };
  for (const j of jobs) if (local.has(j.city.trim().toLowerCase())) add(j.listing);
  for (const l of t?.listings ?? []) add(l);
  for (const j of jobs) add(j.listing);

  return {
    area: page.area,
    video: t?.video ?? null,
    leadPhoto: t?.leadPhoto ?? null,
    ogImage: t?.ogImage ?? null,
    // No template: leave the Eugene badge off out of state, as Portland's template does.
    showTourOfHomes: t?.showTourOfHomes ?? page.region === "Oregon",
    // No agent to give a first-shoot discount to.
    showOffer: false,
    streetOnly: t?.streetOnly ?? false,
    testimonialNameOnly: t?.testimonialNameOnly ?? false,
    newStyle: true,
    prices: t?.prices,
    listings: picked,
  };
});
