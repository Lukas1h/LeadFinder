"use server";

import { brokerageForAgent } from "@/lib/agentBrokerage";
import { cleanPortfolioPrices } from "@/lib/portfolioPrices";
import { getMarkets } from "@/lib/marketsData";
import { marketPortfolioArea } from "@/lib/markets";
import { and, asc, count, desc, eq, ilike, isNotNull, or, sql } from "drizzle-orm";
import { db } from "@/db";
import {
  agents,
  appSettings,
  bookings,
  listings,
  messageSends,
  portfolioEvents,
  portfolioImages,
  portfolioLinks,
  portfolioSessions,
  portfolioTemplates,
  portfolioTownImages,
  type PortfolioContent,
  type PortfolioTemplateContent,
  type PortfolioEvent,
  type PortfolioListing,
  type KitPhotoPicks,
} from "@/db/schema";
import { parseUserAgent } from "@/lib/galleryViews";
import { agentPageRegion, AGENT_PAGE_PHOTOS } from "@/lib/agentPage";
import { finishedJobs } from "@/lib/portfolioJobs";
import { getSiteListingIds, getSiteListings } from "@/lib/siteListings";
import { createPortfolioLink, newestPortfolioLinkForAgent, portfolioUrl } from "@/lib/portfolioLink";
import { pickKitPhotos } from "@/lib/kitPhotoPick";

export interface AgentMatch {
  id: string;
  name: string | null;
  phone: string | null;
  email: string | null;
}

/** Same name search as the booking form's contact field. */
export async function searchAgentsForPortfolio(query: string): Promise<AgentMatch[]> {
  const trimmed = query.trim();
  if (trimmed.length < 2) return [];
  return db
    .select({ id: agents.id, name: agents.name, phone: agents.phone, email: agents.email })
    .from(agents)
    .where(and(isNotNull(agents.name), ilike(agents.name, `%${trimmed}%`)))
    .orderBy(desc(agents.lastContactedAt))
    .limit(8);
}

/** One of an agent's listings that can be picked for the launch kit's sample posts. */
export interface KitListingOption {
  id: string;
  address: string | null;
  city: string | null;
  price: number | null;
}

/** The agent's listings with photos, newest listed first (no listed date last). */
export async function listKitListingsForAgent(agentId: string): Promise<KitListingOption[]> {
  if (!/^[0-9a-f-]{36}$/i.test(agentId)) return [];
  return db
    .select({ id: listings.id, address: listings.address, city: listings.city, price: listings.price })
    .from(listings)
    .where(and(eq(listings.agentId, agentId), sql`cardinality(${listings.photos}) > 0`))
    .orderBy(sql`${listings.listedAt} desc nulls last`);
}

/**
 * Picks the launch-kit sample-post photos for a listing (and the optional
 * second listing for the Pending post) with Gemini, and returns both listings'
 * full photo arrays so the builder can offer swaps.
 */
export async function pickKitPhotosAction(
  listingId: string,
  listing2Id: string | null
): Promise<{ picks: KitPhotoPicks | null; photos: string[]; photos2: string[] }> {
  if (!/^[0-9a-f-]{36}$/i.test(listingId)) return { picks: null, photos: [], photos2: [] };
  const valid2 = listing2Id && /^[0-9a-f-]{36}$/i.test(listing2Id) ? listing2Id : null;
  const [row, row2] = await Promise.all([
    db.select({ photos: listings.photos }).from(listings).where(eq(listings.id, listingId)),
    valid2 ? db.select({ photos: listings.photos }).from(listings).where(eq(listings.id, valid2)) : Promise.resolve([] as { photos: string[] | null }[]),
  ]);
  const photos = row[0]?.photos ?? [];
  const photos2 = row2[0]?.photos ?? [];
  let picks: KitPhotoPicks | null = null;
  try {
    picks = await pickKitPhotos(photos, photos2.length > 0 ? photos2 : null);
  } catch (err) {
    console.error("pickKitPhotosAction failed", err);
  }
  return { picks, photos, photos2 };
}

export interface PortfolioPrefill {
  agent: AgentMatch;
  firstName: string;
  area: string;
  brokerage: string;
  listings: PortfolioListing[];
  /** The area template for their area, if one covers it: its settings go on top of the builder's defaults. */
  template: { id: string; name: string; content: PortfolioTemplateContent } | null;
  /** The showcase shoot the page leads with, so the builder can show which one. */
  featuredBookingId: string | null;
  featured: { bookingId: string; address: string; city: string | null } | null;
}

const LISTINGS_PREFILLED = 3;

/** A cold follow-up's featured shoot only prefills the page this long after it went out. */
const FEATURED_SEND_DAYS = 30;

/**
 * The showcase shoot the agent's latest text was about (message_sends.featured_booking_id),
 * when that text went out in the last 30 days: the page built for their reply
 * leads with it. Only the latest send counts, so a later text about something
 * else leaves the page as it was.
 */
async function lastFeaturedBooking(
  agentId: string
): Promise<{ bookingId: string; address: string; city: string | null } | null> {
  const [send] = await db
    .select({ bookingId: messageSends.featuredBookingId, sentAt: messageSends.sentAt })
    .from(messageSends)
    .where(eq(messageSends.agentId, agentId))
    .orderBy(desc(messageSends.sentAt))
    .limit(1);
  if (!send?.bookingId || Date.now() - send.sentAt.getTime() > FEATURED_SEND_DAYS * 24 * 60 * 60 * 1000) return null;

  const [row] = await db
    .select({
      bookingId: bookings.id,
      address: bookings.address,
      city: bookings.city,
      listingAddress: listings.address,
      listingCity: listings.city,
    })
    .from(bookings)
    .leftJoin(listings, eq(listings.id, bookings.listingId))
    .where(eq(bookings.id, send.bookingId));
  if (!row) return null;
  // A linked listing's address wins, as it does everywhere else.
  const address = (row.listingAddress ?? row.address ?? "").trim();
  if (!address) return null;
  return { bookingId: row.bookingId, address, city: (row.listingCity ?? row.city)?.trim() || null };
}

/**
 * Everything the builder fills in when an agent is picked: their first name,
 * where they list, their brokerage, and Lukas's own finished (completed or
 * invoiced) jobs with a gallery, nearest first — same city, then same side of
 * the valley — as editable listing cards.
 */
/**
 * Where an agent works, worked out now rather than read from agents.homeCity:
 * that column is filled nightly and only for warm-and-up agents, and a
 * portfolio link usually goes out the day someone first replies, before it
 * has been set. The city they list in most (newest wins a tie), else the
 * city of the listing he last texted them about.
 */
async function agentArea(agentId: string): Promise<string | null> {
  const [top] = await db
    .select({ city: sql<string>`initcap(lower(trim(${listings.city})))`, n: count() })
    .from(listings)
    .where(and(eq(listings.agentId, agentId), isNotNull(listings.city), sql`trim(${listings.city}) <> ''`))
    .groupBy(sql`1`)
    .orderBy(desc(count()), desc(sql`max(coalesce(${listings.listedAt}, ${listings.foundAt}))`))
    .limit(1);
  if (top?.city) return top.city;
  const [sent] = await db
    .select({ city: listings.city })
    .from(messageSends)
    .innerJoin(listings, eq(messageSends.listingId, listings.id))
    .where(and(eq(messageSends.agentId, agentId), isNotNull(listings.city)))
    .orderBy(desc(messageSends.sentAt))
    .limit(1);
  return sent?.city?.trim() || null;
}

export async function getPortfolioPrefill(agentId: string): Promise<PortfolioPrefill | null> {
  const [agent] = await db
    .select({
      id: agents.id,
      name: agents.name,
      phone: agents.phone,
      email: agents.email,
      homeCity: agents.homeCity,
      brokerage: agents.brokerage,
      licenseState: agents.licenseState,
    })
    .from(agents)
    .where(eq(agents.id, agentId));
  if (!agent) return null;

  const city0 = (await agentArea(agent.id)) ?? agent.homeCity?.trim() ?? "";
  // Shooter-market agents get the market's portfolioArea ("the Portland
  // area"), not their suburb ("Wilsonville"): the photographer covers the
  // whole market — unless the market words that town its own way for texts
  // (townPhrases: "the Victorville area"), which the page then matches. The
  // template is still matched on the city itself.
  const mk = await getMarkets();
  // A newly licensed agent's state is known (agents.licenseState), and a town
  // name alone can be in two markets: Woodland, CA (Sacramento) is also
  // Woodland, WA (Portland), which once gave a Sacramento agent "the Portland
  // area" and Portland listings. With a state, the market decides the area
  // and its template (templateForLinkArea) rather than the bare town name.
  const state = agent.licenseState?.trim() || null;
  const shooter = mk.shooterMarket(mk.marketFor({ city: city0, state }));
  const area = (shooter ? marketPortfolioArea(shooter, city0) : null) ?? city0;
  const template = state && shooter ? await templateForLinkArea(area) : await templateForArea(city0);
  const jobs = await finishedJobs();
  const city = city0.toLowerCase();
  const region = agentPageRegion(city0, mk);
  const rank = (jobCity: string) => (jobCity.toLowerCase() === city ? 0 : agentPageRegion(jobCity, mk) === region ? 1 : 2);
  const nearest = jobs
    .map((j, i) => ({ ...j, i }))
    .sort((a, b) => rank(a.city) - rank(b.city) || a.i - b.i)
    .slice(0, LISTINGS_PREFILLED)
    .map((j) => j.listing);
  const featured = await lastFeaturedBooking(agent.id);

  return {
    agent: { id: agent.id, name: agent.name, phone: agent.phone, email: agent.email },
    firstName: agent.name?.trim().split(/\s+/)[0] ?? "",
    area,
    brokerage: (await brokerageForAgent(agent.id, agent.brokerage)) ?? "",
    // A template's listings, when it sets any, replace the nearest jobs.
    listings: template?.content.listings?.length ? template.content.listings : nearest,
    template: template ? { id: template.id, name: template.name, content: template.content } : null,
    featuredBookingId: featured?.bookingId ?? null,
    featured,
  };
}

/** For adding a job to the listings by hand — finished jobs only, matched on address or city. */
export async function searchJobsForPortfolio(query: string): Promise<PortfolioListing[]> {
  const trimmed = query.trim();
  if (trimmed.length < 2) return [];
  const like = `%${trimmed}%`;
  return (await finishedJobs(or(ilike(bookings.address, like), ilike(bookings.city, like)), 8)).map((j) => j.listing);
}

const MAX_IMAGE_BYTES = 8 * 1024 * 1024;

/** A before/after photo for the page; returns the public URL to store in the content. */
export async function uploadPortfolioImage(formData: FormData): Promise<{ url: string }> {
  const file = formData.get("file");
  if (!(file instanceof File) || !file.type.startsWith("image/")) throw new Error("That isn't an image");
  if (file.size > MAX_IMAGE_BYTES) throw new Error("Image is too big (8 MB max)");
  const [row] = await db
    .insert(portfolioImages)
    .values({ mimeType: file.type, data: Buffer.from(await file.arrayBuffer()) })
    .returning({ id: portfolioImages.id });
  return { url: `/api/portfolio-image/${row.id}` };
}

export async function createPortfolioLinkAction(
  agentId: string | null,
  content: PortfolioContent
): Promise<{ id: string; slug: string; url: string }> {
  // One page per agent: an agent who already has one gets it back instead of
  // a duplicate (the web's ?agent new-link page redirects to its editor before
  // this runs; the iPhone API uses the returned id/url).
  if (agentId) {
    const existing = await newestPortfolioLinkForAgent(agentId);
    if (existing) return { id: existing.id, slug: existing.slug, url: existing.url };
  }
  // Left out (the iPhone builder doesn't know it): the area template decides.
  if (content.streetOnly === undefined || content.testimonialNameOnly === undefined) {
    const d = await templatePageFlags(content.area);
    content = { ...content, streetOnly: content.streetOnly ?? d.streetOnly, testimonialNameOnly: content.testimonialNameOnly ?? d.testimonialNameOnly };
  }
  if (content.launchKit === undefined) content = { ...content, launchKit: false };
  if (content.kitListingId === undefined) content = { ...content, kitListingId: null };
  if (content.kitListingId2 === undefined) content = { ...content, kitListingId2: null };
  if (content.kitPhotos === undefined) content = { ...content, kitPhotos: null };
  const { id, slug } = await createPortfolioLink(agentId, content);
  return { id, slug, url: portfolioUrl(slug) };
}

/**
 * The agent's portfolio page, creating it when they don't have one yet: the
 * page a send makes with the builder's own defaults over the agent's prefill
 * (nearest jobs, area template settings), so an automatic or quick-action
 * send that needs {{portfolioLink}} creates it on send instead of failing.
 * Lukas can still edit the page afterwards on the Portfolio links page.
 */
/** The promise's value, or null when it takes longer than `ms`. */
function withTimeout<T>(p: Promise<T>, ms: number): Promise<T | null> {
  return Promise.race([p, new Promise<null>((resolve) => setTimeout(() => resolve(null), ms))]);
}

export async function ensurePortfolioLinkForAgent(
  agentId: string
): Promise<{ url: string; created: boolean } | { error: string }> {
  const existing = await newestPortfolioLinkForAgent(agentId);
  if (existing) return { url: existing.url, created: false };
  const prefill = await getPortfolioPrefill(agentId);
  if (!prefill) return { error: "That agent is gone" };
  const t = prefill.template?.content;
  const content: PortfolioContent = {
    area: prefill.area.trim() || null,
    agentFirstName: prefill.firstName.trim() || null,
    brokerage: prefill.brokerage.trim() || null,
    video: t?.video ?? "summit",
    leadPhoto: t?.leadPhoto ?? AGENT_PAGE_PHOTOS[0].key,
    showTourOfHomes: t?.showTourOfHomes ?? true,
    showOffer: t?.showOffer ?? true,
    streetOnly: t?.streetOnly ?? false,
    testimonialNameOnly: t?.testimonialNameOnly ?? false,
    newStyle: true,
    listings: prefill.listings,
    ogImage: t?.ogImage ?? null,
    featuredBookingId: prefill.featured?.bookingId ?? null,
    myPhone: null,
    // Automatic links get the launch-kit design (Lukas, 2026-12-28) with their
    // newest listing and Gemini's photo picks; no listing = our own posts.
    launchKit: true,
    kitListingId: null,
    kitListingId2: null,
    kitPhotos: null,
  };
  const [listing] = await listKitListingsForAgent(agentId);
  if (listing) {
    content.kitListingId = listing.id;
    content.kitPhotos = await withTimeout(pickKitPhotosAction(listing.id, null).then((r) => r.picks), 15_000).catch(() => null);
  }
  const saved = await createPortfolioLinkAction(agentId, content);
  return { url: saved.url, created: true };
}

export interface PortfolioLinkSummary {
  id: string;
  slug: string;
  url: string;
  agentName: string | null;
  /** The attached agent's agents.portfolioEngagement (across all their links). */
  agentEngagement: "bounced" | "viewed" | null;
  createdAt: Date;
  viewCount: number;
  lastViewedAt: Date | null;
  visits: number;
  activeSeconds: number;
  contactSaves: number;
  bookTaps: number;
}

export async function listPortfolioLinks(): Promise<PortfolioLinkSummary[]> {
  const visits = db
    .select({
      linkId: portfolioSessions.linkId,
      visits: count().as("visits"),
      activeSeconds: sql<number>`coalesce(sum(${portfolioSessions.activeSeconds}), 0)::int`.as("active_seconds"),
    })
    .from(portfolioSessions)
    .groupBy(portfolioSessions.linkId)
    .as("visits");
  const taps = db
    .select({
      linkId: portfolioEvents.linkId,
      contactSaves: sql<number>`count(*) filter (where ${portfolioEvents.event} = 'save_contact')::int`.as("contact_saves"),
      bookTaps: sql<number>`count(*) filter (where ${portfolioEvents.event} = 'book_shoot')::int`.as("book_taps"),
    })
    .from(portfolioEvents)
    .groupBy(portfolioEvents.linkId)
    .as("taps");
  const rows = await db
    .select({
      id: portfolioLinks.id,
      slug: portfolioLinks.slug,
      agentName: agents.name,
      agentEngagement: agents.portfolioEngagement,
      createdAt: portfolioLinks.createdAt,
      viewCount: portfolioLinks.viewCount,
      lastViewedAt: portfolioLinks.lastViewedAt,
      visits: visits.visits,
      activeSeconds: visits.activeSeconds,
      contactSaves: taps.contactSaves,
      bookTaps: taps.bookTaps,
    })
    .from(portfolioLinks)
    .leftJoin(agents, eq(agents.id, portfolioLinks.agentId))
    .leftJoin(visits, eq(visits.linkId, portfolioLinks.id))
    .leftJoin(taps, eq(taps.linkId, portfolioLinks.id))
    .orderBy(desc(portfolioLinks.createdAt))
    .limit(50);
  return rows.map((r) => ({
    ...r,
    url: portfolioUrl(r.slug),
    visits: r.visits ?? 0,
    activeSeconds: r.activeSeconds ?? 0,
    contactSaves: r.contactSaves ?? 0,
    bookTaps: r.bookTaps ?? 0,
  }));
}

export interface PortfolioVisit {
  id: string;
  startedAt: Date;
  lastSeenAt: Date;
  activeSeconds: number;
  maxScrollPct: number;
  sectionSeconds: Record<string, number>;
  screen: string | null;
  device: string;
  browser: string;
  location: string | null;
  ip: string | null;
  events: { id: string; event: PortfolioEvent; detail: string | null; at: Date }[];
}

export interface PortfolioActivity {
  id: string;
  slug: string;
  url: string;
  agentId: string | null;
  agentName: string | null;
  createdAt: Date;
  area: string | null;
  viewCount: number;
  visits: PortfolioVisit[];
}

/** Everything recorded for one link (src/app/portfolio/[slug]/tracker.tsx), newest visit first. */
export async function getPortfolioActivity(linkId: string): Promise<PortfolioActivity | null> {
  const [link] = await db
    .select({
      id: portfolioLinks.id,
      slug: portfolioLinks.slug,
      agentId: portfolioLinks.agentId,
      agentName: agents.name,
      createdAt: portfolioLinks.createdAt,
      content: portfolioLinks.content,
      viewCount: portfolioLinks.viewCount,
    })
    .from(portfolioLinks)
    .leftJoin(agents, eq(agents.id, portfolioLinks.agentId))
    .where(eq(portfolioLinks.id, linkId));
  if (!link) return null;

  const [sessions, events] = await Promise.all([
    db.select().from(portfolioSessions).where(eq(portfolioSessions.linkId, linkId)).orderBy(desc(portfolioSessions.startedAt)).limit(100),
    db.select().from(portfolioEvents).where(eq(portfolioEvents.linkId, linkId)).orderBy(asc(portfolioEvents.at)),
  ]);

  return {
    id: link.id,
    slug: link.slug,
    url: portfolioUrl(link.slug),
    agentId: link.agentId,
    agentName: link.agentName,
    createdAt: link.createdAt,
    area: link.content.area ?? null,
    viewCount: link.viewCount,
    visits: sessions.map((s) => {
      const { device, browser } = parseUserAgent(s.userAgent);
      return {
        id: s.id,
        startedAt: s.startedAt,
        lastSeenAt: s.lastSeenAt,
        activeSeconds: s.activeSeconds,
        maxScrollPct: s.maxScrollPct,
        sectionSeconds: s.sectionSeconds,
        screen: s.screen,
        device,
        browser,
        location: [s.city, s.region, s.country && s.country !== "US" ? s.country : null].filter(Boolean).join(", ") || null,
        ip: s.ip,
        events: events.filter((e) => e.sessionId === s.id).map((e) => ({ id: e.id, event: e.event, detail: e.detail, at: e.at })),
      };
    }),
  };
}

/** An existing link, as the builder's starting state for editing it. */
export async function getPortfolioLinkForEdit(linkId: string): Promise<{
  linkId: string;
  url: string;
  agent: AgentMatch | null;
  content: PortfolioContent;
} | null> {
  const [row] = await db
    .select({ id: portfolioLinks.id, slug: portfolioLinks.slug, content: portfolioLinks.content, agentId: portfolioLinks.agentId })
    .from(portfolioLinks)
    .where(eq(portfolioLinks.id, linkId));
  if (!row) return null;
  const [agent] = row.agentId
    ? await db.select({ id: agents.id, name: agents.name, phone: agents.phone, email: agents.email }).from(agents).where(eq(agents.id, row.agentId))
    : [];
  return { linkId: row.id, url: portfolioUrl(row.slug), agent: agent ?? null, content: row.content };
}

/** Saves changes to a link in place — same URL, same activity. */
export async function updatePortfolioLinkAction(linkId: string, agentId: string | null, content: PortfolioContent): Promise<{ id: string; slug: string; url: string }> {
  // The builder doesn't edit prices, so they survive a save. The featured shoot
  // survives when the field is left out (iPhone builds that don't know it);
  // an explicit null is the builder's Remove and clears it.
  if (
    !content.prices ||
    content.featuredBookingId === undefined ||
    content.myPhone === undefined ||
    content.streetOnly === undefined ||
    content.testimonialNameOnly === undefined ||
    content.launchKit === undefined ||
    content.kitListingId === undefined ||
    content.kitListingId2 === undefined ||
    content.kitPhotos === undefined
  ) {
    const [existing] = await db.select({ content: portfolioLinks.content }).from(portfolioLinks).where(eq(portfolioLinks.id, linkId));
    if (content.streetOnly === undefined || content.testimonialNameOnly === undefined) {
      const d = await templatePageFlags(content.area);
      content = {
        ...content,
        streetOnly: content.streetOnly ?? existing?.content.streetOnly ?? d.streetOnly,
        testimonialNameOnly: content.testimonialNameOnly ?? existing?.content.testimonialNameOnly ?? d.testimonialNameOnly,
      };
    }
    if (!content.prices && existing?.content.prices) content = { ...content, prices: existing.content.prices };
    if (content.myPhone === undefined && existing?.content.myPhone) content = { ...content, myPhone: existing.content.myPhone };
    if (content.featuredBookingId === undefined && existing?.content.featuredBookingId) {
      content = { ...content, featuredBookingId: existing.content.featuredBookingId };
    }
    if (content.launchKit === undefined && existing?.content.launchKit !== undefined) {
      content = { ...content, launchKit: existing.content.launchKit };
    }
    if (content.kitListingId === undefined && existing?.content.kitListingId) {
      content = { ...content, kitListingId: existing.content.kitListingId };
    }
    if (content.kitListingId2 === undefined && existing?.content.kitListingId2) {
      content = { ...content, kitListingId2: existing.content.kitListingId2 };
    }
    if (content.kitPhotos === undefined && existing?.content.kitPhotos) {
      content = { ...content, kitPhotos: existing.content.kitPhotos };
    }
  }
  const [row] = await db.update(portfolioLinks).set({ agentId, content }).where(eq(portfolioLinks.id, linkId)).returning({ slug: portfolioLinks.slug });
  if (!row) throw new Error("That link no longer exists");
  return { id: linkId, slug: row.slug, url: portfolioUrl(row.slug) };
}

export interface TownImage {
  town: string;
  label: string;
  imageSrc: string;
}

/** The town photos (link previews for pages without a before/after), A–Z. */
export async function listTownImages(): Promise<TownImage[]> {
  return db
    .select({ town: portfolioTownImages.town, label: portfolioTownImages.label, imageSrc: portfolioTownImages.imageSrc })
    .from(portfolioTownImages)
    .orderBy(asc(portfolioTownImages.town));
}

/** Areas links already use, or agents list in, that have no town photo yet, most common first. */
export async function townsWithoutImages(): Promise<string[]> {
  const rows = await db.execute<{ town: string }>(sql`
    select initcap(t.town) as town from (
      select lower(trim(content->>'area')) as town from portfolio_links where coalesce(trim(content->>'area'), '') <> ''
      union all
      select lower(trim(home_city)) from agents where coalesce(trim(home_city), '') <> ''
    ) t
    where t.town not in (select town from portfolio_town_images)
    group by t.town order by count(*) desc limit 20`);
  return rows.rows.map((r) => r.town);
}

export async function saveTownImage(label: string, imageSrc: string): Promise<void> {
  const trimmed = label.trim();
  if (!trimmed) throw new Error("Which town is it?");
  if (!/^\/api\/portfolio-image\/[0-9a-f-]{36}$/i.test(imageSrc)) throw new Error("Upload a photo first");
  await db
    .insert(portfolioTownImages)
    .values({ town: trimmed.toLowerCase(), label: trimmed, imageSrc })
    .onConflictDoUpdate({ target: portfolioTownImages.town, set: { label: trimmed, imageSrc, updatedAt: new Date() } });
}

export async function deleteTownImage(town: string): Promise<void> {
  await db.delete(portfolioTownImages).where(eq(portfolioTownImages.town, town));
}

export interface PortfolioTemplateSummary {
  id: string;
  name: string;
  towns: string[];
  content: PortfolioTemplateContent;
}

/** Area templates (settings page), A–Z. */
export async function listPortfolioTemplates(): Promise<PortfolioTemplateSummary[]> {
  return db
    .select({ id: portfolioTemplates.id, name: portfolioTemplates.name, towns: portfolioTemplates.towns, content: portfolioTemplates.content })
    .from(portfolioTemplates)
    .orderBy(asc(portfolioTemplates.name));
}

/** The template covering an area (case-insensitive town match), newest edit wins if two claim the same town. */
export async function templateForArea(area: string): Promise<PortfolioTemplateSummary | null> {
  const town = area.trim().toLowerCase();
  if (!town) return null;
  const [row] = await db
    .select({ id: portfolioTemplates.id, name: portfolioTemplates.name, towns: portfolioTemplates.towns, content: portfolioTemplates.content })
    .from(portfolioTemplates)
    .where(sql`${town} = any(${portfolioTemplates.towns})`)
    .orderBy(desc(portfolioTemplates.updatedAt))
    .limit(1);
  return row ?? null;
}

/**
 * The area template for a link's area: the same exact-town match the builder
 * uses, and for a shooter-market area ("the Sacramento area") the template
 * covering the market's base town, else its first town.
 */
export async function templateForLinkArea(area: string): Promise<PortfolioTemplateSummary | null> {
  const direct = await templateForArea(area);
  if (direct) return direct;
  const mk = await getMarkets();
  const m = mk.shooterMarketForArea(area);
  if (!m) return null;
  return (await templateForArea(m.base.name.toLowerCase())) ?? (await templateForArea(mk.shooterMarketTowns(m.key)[0] ?? ""));
}

/** A new link's page flags when the builder doesn't send them: its area template's settings, else off. */
async function templatePageFlags(area: string | null | undefined): Promise<{ streetOnly: boolean; testimonialNameOnly: boolean }> {
  const a = area?.trim();
  const t = a ? (await templateForLinkArea(a))?.content : undefined;
  return { streetOnly: t?.streetOnly ?? false, testimonialNameOnly: t?.testimonialNameOnly ?? false };
}

/** Creates (no id) or replaces a template. Towns are stored lowercased; content keeps only what a template can set. */
export async function savePortfolioTemplate(input: { id: string | null; name: string; towns: string[]; content: PortfolioTemplateContent }): Promise<{ id: string }> {
  const name = input.name.trim();
  if (!name) throw new Error("Give the template a name");
  const towns = [...new Set(input.towns.map((t) => t.trim().toLowerCase()).filter(Boolean))];
  if (towns.length === 0) throw new Error("Add at least one city");
  const c = input.content;
  const saved =
    input.id && (c.streetOnly === undefined || c.testimonialNameOnly === undefined)
      ? (await db.select({ content: portfolioTemplates.content }).from(portfolioTemplates).where(eq(portfolioTemplates.id, input.id)))[0]?.content
      : undefined;
  const content: PortfolioTemplateContent = {
    listings: c.listings ?? [],
    showTourOfHomes: c.showTourOfHomes ?? true,
    showOffer: c.showOffer ?? true,
    // Left out (a builder tab loaded before the setting existed): keep the saved value.
    streetOnly: c.streetOnly ?? saved?.streetOnly ?? false,
    testimonialNameOnly: c.testimonialNameOnly ?? saved?.testimonialNameOnly ?? false,
    video: c.video ?? null,
    leadPhoto: c.leadPhoto ?? null,
    ogImage: c.ogImage || null,
    prices: cleanPortfolioPrices(c.prices),
  };
  if (input.id) {
    const [row] = await db
      .update(portfolioTemplates)
      .set({ name, towns, content, updatedAt: new Date() })
      .where(eq(portfolioTemplates.id, input.id))
      .returning({ id: portfolioTemplates.id });
    if (!row) throw new Error("That template no longer exists");
    return row;
  }
  const [row] = await db.insert(portfolioTemplates).values({ name, towns, content }).returning({ id: portfolioTemplates.id });
  return row;
}

export async function deletePortfolioTemplate(id: string): Promise<void> {
  await db.delete(portfolioTemplates).where(eq(portfolioTemplates.id, id));
}

/** The main website's "Recent listings" as it shows now, and whether they were picked or are the newest-jobs default. */
export async function getSiteListingsForSettings(): Promise<{ listings: PortfolioListing[]; picked: boolean }> {
  const [ids, listings] = await Promise.all([getSiteListingIds(), getSiteListings()]);
  return { listings, picked: ids.length > 0 };
}

/** Saves the jobs the main website shows, in order; none = back to the newest three. */
export async function saveSiteListings(bookingIds: string[]): Promise<void> {
  const ids = [...new Set(bookingIds)];
  const siteListingIds = ids.length ? ids : null;
  await db
    .insert(appSettings)
    .values({ id: "singleton", siteListingIds })
    .onConflictDoUpdate({ target: appSettings.id, set: { siteListingIds } });
}
