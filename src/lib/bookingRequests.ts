import { after } from "next/server";
import { revalidatePath } from "next/cache";
import { and, eq, isNull, sql } from "drizzle-orm";
import { db } from "@/db";
import { agentInteractions, agents, bookingLineItems, bookingRequests, bookings, listings, portfolioLinks } from "@/db/schema";
import { normalizeName, normalizePhone } from "@/lib/normalize";
import { resolveAgentId, attributeBookingToSend } from "@/lib/agentIdentity";
import { initialStage } from "@/lib/bookingStage";
import { refreshBookingAirspace } from "@/lib/airspace";
import { geocodeBooking } from "@/lib/geocode";
import { broadcastPush } from "@/lib/push";
import { addDays, formatScheduleDay, todayScheduleDate, toScheduleDateTime } from "@/lib/schedule";
import { getAreaPage, areaPageContent } from "@/lib/areaPages";
import { bumpAgentRelationshipOnMilestone } from "@/app/actions";
import { pageFacts } from "@/lib/pageFacts";
import type { PortfolioPrices } from "@/lib/portfolioPrices";
import { quoteServices, servicePrice, type MenuService, type PricingMenu } from "@/lib/pricingMenu";

/**
 * The booking form (/book, src/app/book): an agent picks what they need,
 * where, which days work, and leaves a name and number. Instead of a text to
 * Lukas, the request becomes a tentative booking right away (Booked page,
 * "Tentative"), with the days they picked in its notes, and a push. Lukas
 * matches the days against his shooters, then confirms the date (or texts
 * them a different one).
 */

/**
 * "tour3d" = Zillow 3D tour + floor plan (MenuService "zillow3d"), only in
 * markets that offer it (Portland, 2026-12-09). "floorPlan" and "reel" only
 * in markets with a pricing menu (2026-12-10) that price them above 0.
 */
export const BOOKING_SERVICES = ["photos", "drone", "floorPlan", "tour3d", "reel", "video"] as const;
export type BookingService = (typeof BOOKING_SERVICES)[number];

/** Booking key → pricing-menu service ("tour3d" ↔ "zillow3d"). */
export function bookingToMenuService(s: BookingService): MenuService {
  return s === "tour3d" ? "zillow3d" : s;
}

/** The booking keys this market offers: with a menu, every service priced above 0; without one, today's four (3D only where offered). */
export function offeredBookingServices(prices: PortfolioPrices, menu: PricingMenu | null): BookingService[] {
  return BOOKING_SERVICES.filter((s) =>
    menu ? servicePrice(prices, bookingToMenuService(s)) > 0 : s === "photos" || s === "drone" || s === "video" || (s === "tour3d" && prices.zillow3d > 0)
  );
}

/** Line items for what they picked: the market's packages when it has a menu, else the original bundle logic. */
export function bookingQuote(services: BookingService[], prices: PortfolioPrices, menu: PricingMenu | null): { description: string; amount: number }[] {
  const offered = offeredBookingServices(prices, menu);
  const picked = services.filter((s) => offered.includes(s));
  if (!menu) return bookingLineItemsFor(picked, prices);
  return quoteServices(prices, menu, picked.map(bookingToMenuService))?.lines ?? [];
}

/** How many days ahead the form offers. */
export const BOOKING_DAYS_AHEAD = 14;

/** Who the form is for and what it charges, from where it was opened. */
export interface BookingFormContext {
  /** The agent page's slug (?p=) or area page's slug (?a=), whichever opened it. */
  slug: string | null;
  areaSlug: string | null;
  portfolioLinkId: string | null;
  agentId: string | null;
  /** Prefill: the linked agent's first name and phone. */
  agentName: string | null;
  agentPhone: string | null;
  /** "the Portland area", "Eugene"… */
  area: string;
  prices: PortfolioPrices;
  /** The market's packages; null = the original photos + bundle pricing. */
  menu: PricingMenu | null;
  /** Lukas's number for this market, "+15414303372". */
  lukasPhone: string;
}

export async function loadBookingFormContext(params: { p?: string | null; a?: string | null }): Promise<BookingFormContext> {
  const slug = params.p?.trim() || null;
  if (slug) {
    const [link] = await db.select().from(portfolioLinks).where(eq(portfolioLinks.slug, slug));
    if (link) {
      const [agent] = link.agentId
        ? await db.select({ name: agents.name, phone: agents.phone }).from(agents).where(eq(agents.id, link.agentId))
        : [];
      const f = await pageFacts(link.content, agent?.phone ?? null);
      return {
        slug,
        areaSlug: null,
        portfolioLinkId: link.id,
        agentId: link.agentId,
        agentName: agent?.name ?? link.content.agentFirstName ?? null,
        agentPhone: agent?.phone ?? null,
        area: f.area,
        prices: f.prices,
        menu: f.menu,
        lukasPhone: f.phone,
      };
    }
  }
  const page = params.a ? await getAreaPage(params.a) : null;
  const content = page ? await areaPageContent(page) : { area: "Eugene" };
  const f = await pageFacts(content, null, true);
  return {
    slug: null,
    areaSlug: page?.slug ?? null,
    portfolioLinkId: null,
    agentId: null,
    agentName: null,
    agentPhone: null,
    area: page ? f.area : "",
    prices: f.prices,
    menu: f.menu,
    lukasPhone: f.phone,
  };
}

/** The days the form offers: today on, Pacific. */
export function bookingFormDays(): { date: string; label: string }[] {
  const today = todayScheduleDate();
  return Array.from({ length: BOOKING_DAYS_AHEAD }, (_, i) => {
    const date = addDays(today, i);
    return { date, label: formatScheduleDay(date, today) };
  });
}

/**
 * Line items for what they picked, at this page's prices. Photos + drone +
 * video = the bundle (a 3D tour is its own line on top, never in the bundle);
 * photos + 3D tour = the Listing Package where the market has one.
 */
export function bookingLineItemsFor(services: BookingService[], prices: PortfolioPrices): { description: string; amount: number }[] {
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
  const items: { description: string; amount: number }[] = [];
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

export interface BookingRequestInput {
  p?: string | null;
  a?: string | null;
  services: string[];
  address: string;
  dates: string[];
  name: string;
  phone: string;
  notes?: string | null;
}

/** 10:00 Pacific on a Pacific date, as an instant (the tentative booking's placeholder time). */
function pacificMorning(date: string): Date {
  const guess = new Date(`${date}T10:00:00Z`);
  const p = toScheduleDateTime(guess);
  const [h, m] = p.time.split(":").map(Number);
  const dayShift = p.date < date ? 24 * 60 : 0;
  return new Date(guess.getTime() + (10 * 60 - (h * 60 + m) + dayShift) * 60_000);
}

/** "123 Main St, Sacramento, CA 95814" → street "123 Main St", city "Sacramento". */
function splitAddress(raw: string): { street: string; city: string | null; state: string | null } {
  const parts = raw.split(",").map((s) => s.trim()).filter(Boolean);
  if (parts.length < 2) return { street: raw.trim(), city: null, state: null };
  let state: string | null = null;
  let rest = parts.slice(1);
  const last = rest[rest.length - 1];
  const st = last.match(/^([A-Za-z]{2})(\s+\d{5}(-\d{4})?)?$/);
  if (st && rest.length > 1) {
    state = st[1].toUpperCase();
    rest = rest.slice(0, -1);
  } else {
    const inline = last.match(/^(.*?)\s+([A-Za-z]{2})(\s+\d{5}(-\d{4})?)?$/);
    if (inline && rest.length === 1 && /^(OR|WA|CA)$/i.test(inline[2])) {
      state = inline[2].toUpperCase();
      rest = [inline[1]];
    }
  }
  return { street: parts[0], city: rest.join(", ") || null, state };
}

function dayLabel(date: string): string {
  return new Date(`${date}T12:00:00Z`).toLocaleDateString("en-US", { weekday: "short", month: "short", day: "numeric", timeZone: "UTC" }).replace(",", "");
}

export type BookingRequestResult =
  | { ok: true; firstName: string | null; items: { description: string; amount: number }[] }
  | { ok: false; error: string };

export async function submitBookingRequest(input: BookingRequestInput): Promise<BookingRequestResult> {
  const requested = BOOKING_SERVICES.filter((s) => input.services?.includes(s));
  const address = (input.address ?? "").trim().slice(0, 300);
  const name = normalizeName((input.name ?? "").trim().slice(0, 120));
  const phoneDigits = (input.phone ?? "").replace(/\D/g, "").replace(/^1(\d{10})$/, "$1");
  const notes = (input.notes ?? "").trim().slice(0, 1000) || null;
  const allowed = new Set(bookingFormDays().map((d) => d.date));
  const dates = [...new Set((input.dates ?? []).filter((d) => allowed.has(d)))].sort();

  if (requested.length === 0) return { ok: false, error: "Pick what you need." };
  if (address.length < 4) return { ok: false, error: "Enter the listing's address." };
  if (!name) return { ok: false, error: "Enter your name." };
  if (phoneDigits.length !== 10) return { ok: false, error: "Enter a 10-digit phone number." };
  const phone = normalizePhone(phoneDigits);

  const ctx = await loadBookingFormContext({ p: input.p, a: input.a });

  // The link's agent, unless a different agent on file owns the number typed
  // (someone they forwarded the link to): then that agent.
  let agentId: string | null = null;
  const [byPhone] = await db.select({ id: agents.id }).from(agents).where(eq(agents.phone, phone));
  if (byPhone) agentId = byPhone.id;
  else if (ctx.agentId) {
    agentId = ctx.agentId;
    await db.update(agents).set({ phone }).where(and(eq(agents.id, agentId), isNull(agents.phone))).catch(() => {});
  } else agentId = await resolveAgentId(phone, name);

  const { street, city, state } = splitAddress(address);
  // Their listing, if it's one the app already has: the booking links to it
  // (photos, airspace, the listing marked booked). Only an unambiguous match.
  const matches = await db
    .select({ id: listings.id })
    .from(listings)
    .where(
      and(
        sql`lower(trim(${listings.address})) = ${street.toLowerCase()}`,
        city ? sql`lower(trim(${listings.city})) = ${city.toLowerCase()}` : sql`true`,
        isNull(listings.bookingId)
      )
    )
    .limit(2);
  const listingId = matches.length === 1 ? matches[0].id : null;

  // Prices: an agent page's own (what that agent was shown). Otherwise the
  // market of the city in the address, so a Portland listing booked from the
  // main site gets Portland prices; no city = the page's (default) prices.
  const facts = !ctx.slug && city ? await pageFacts({ area: city }, null) : { prices: ctx.prices, menu: ctx.menu };
  const { prices, menu } = facts;
  // Only what this market offers (price > 0); anything else is dropped.
  const offered = offeredBookingServices(prices, menu);
  const services = requested.filter((s) => offered.includes(s));
  if (services.length === 0) return { ok: false, error: "Pick what you need." };
  const items = bookingQuote(services, prices, menu);
  const when = dates.length ? dates.map(dayLabel).join(" · ") : "any day";
  const requestNote = [
    `Booked online ${toScheduleDateTime(new Date()).date}: ${services.join(" + ")}.`,
    `Days that work: ${when}.`,
    notes ? `Their note: ${notes}` : null,
    listingId ? null : `Address as typed: ${address}`,
  ]
    .filter(Boolean)
    .join("\n");

  const [booking] = await db
    .insert(bookings)
    .values({
      listingId,
      address: listingId ? null : street,
      city: listingId ? null : city ?? (ctx.area.replace(/^the\s+/i, "").replace(/\s+area$/i, "") || null),
      state: listingId ? null : state,
      contactAgentId: agentId,
      jobDate: dates.length ? pacificMorning(dates[0]) : null,
      dateTentative: true,
      stage: initialStage(true),
      notes: requestNote,
    })
    .returning({ id: bookings.id });
  if (!booking) return { ok: false, error: "Something went wrong. Please try again." };

  if (items.length) await db.insert(bookingLineItems).values(items.map((li) => ({ ...li, bookingId: booking.id })));

  await db.insert(bookingRequests).values({
    bookingId: booking.id,
    agentId,
    portfolioLinkId: ctx.portfolioLinkId,
    areaSlug: ctx.areaSlug,
    name,
    phone,
    address,
    services,
    preferredDates: dates,
    notes,
  });

  if (listingId) {
    await db.update(listings).set({ status: "booked", statusChangedAt: new Date(), bookingId: booking.id }).where(eq(listings.id, listingId));
  }

  if (agentId) {
    await db.insert(agentInteractions).values({
      agentId,
      listingId,
      channel: "other",
      direction: "inbound",
      note: `Booked a shoot on the booking form: ${services.join(" + ")} at ${address}. Days that work: ${when}.${notes ? ` Note: ${notes}` : ""}`,
      source: "app",
    });
    await bumpAgentRelationshipOnMilestone(phone, name, "booked");
    await attributeBookingToSend(booking.id, agentId, new Date());
  }

  after(() => refreshBookingAirspace(booking.id));
  after(() => geocodeBooking(booking.id));

  await broadcastPush({
    title: `${name} booked a shoot`,
    body: `${services.map((s) => s[0].toUpperCase() + s.slice(1)).join(" + ")} · ${address} · ${dates.length ? when : "any day"}`,
    url: "/booked",
  }).catch((err) => console.error("booking request push failed", err));

  revalidatePath("/booked");
  revalidatePath("/agents");
  return { ok: true, firstName: name.split(/\s+/)[0] || null, items };
}
