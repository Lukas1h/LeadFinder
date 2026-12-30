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
import { agentMarketPricing, getOrCreateAgentDashboard } from "@/lib/agentDashboard";
import {
  BOOKING_CALENDAR_DAYS,
  BOOKING_SERVICES,
  PREFERRED_TIMES,
  SOCIAL_KIT,
  addOnLineDescription,
  bestQuote,
  bookingQuote,
  buildBookingMenu,
  normalizeFlyerQuantity,
  offeredBookingServices,
  pickFromBooking,
  quoteBooking,
  type BookingService,
} from "@/lib/bookingMenu";
import type { PortfolioPrices } from "@/lib/portfolioPrices";
import type { PricingMenu } from "@/lib/pricingMenu";

export {
  BOOKING_CALENDAR_DAYS,
  BOOKING_SERVICES,
  PREFERRED_TIMES,
  bookingQuote,
  bookingToMenuService,
  buildBookingMenu,
  offeredBookingServices,
  quoteBooking,
  upsellFor,
  type BookingAddOnKey,
  type BookingAddOnOption,
  type BookingMenu,
  type BookingPackageOption,
  type BookingQuote,
  type BookingQuoteLine,
  type BookingService,
  type BookingUpsell,
  type PreferredTime,
} from "@/lib/bookingMenu";

/**
 * The booking form (/book, src/app/book): an agent picks what they need,
 * where, which days work, and leaves a name and number. Instead of a text to
 * Lukas, the request becomes a tentative booking right away (Booked page,
 * "Tentative"), with the days they picked in its notes, and a push. Lukas
 * matches the days against his shooters, then confirms the date (or texts
 * them a different one).
 */

/** How many days ahead the form offers. */
export const BOOKING_DAYS_AHEAD = 14;
/** The dashboard's calendar reaches further out than the public form's chips. */
export const DASHBOARD_BOOKING_DAYS_AHEAD = 60;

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
  /** The market the page belongs to, for the booking menu. */
  marketKey: string | null;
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
        marketKey: f.marketKey,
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
    marketKey: page ? f.marketKey : null,
    prices: f.prices,
    menu: f.menu,
    lukasPhone: f.phone,
  };
}

/**
 * The prices and menu a booking gets: an agent page's own (what that agent
 * was shown), else the city in the typed address, else the signed-in agent's
 * market, else the area page / default. The menu API and submit both use this
 * so the preview always equals what's charged.
 */
export async function resolveBookingPricing(params: {
  p?: string | null;
  a?: string | null;
  agentId?: string | null;
  address?: string | null;
}): Promise<{
  area: string;
  marketKey: string | null;
  prices: PortfolioPrices;
  menu: PricingMenu | null;
  ctx: BookingFormContext | null;
}> {
  const p = params.p?.trim();
  if (p) {
    const ctx = await loadBookingFormContext({ p });
    if (ctx.slug) return { area: ctx.area, marketKey: ctx.marketKey, prices: ctx.prices, menu: ctx.menu, ctx };
  }
  const { city } = splitAddress(params.address ?? "");
  if (city) {
    const f = await pageFacts({ area: city }, null);
    return { area: f.area, marketKey: f.marketKey, prices: f.prices, menu: f.menu, ctx: null };
  }
  const agentId = params.agentId?.trim();
  if (agentId) {
    const m = await agentMarketPricing(agentId);
    if (m) return { area: m.area, marketKey: m.marketKey, prices: m.prices, menu: m.menu, ctx: null };
  }
  const ctx = await loadBookingFormContext({ a: params.a });
  return { area: ctx.area, marketKey: ctx.marketKey, prices: ctx.prices, menu: ctx.menu, ctx };
}

/** The days the form offers: today on, Pacific. */
export function bookingFormDays(daysAhead = BOOKING_DAYS_AHEAD): { date: string; label: string }[] {
  const today = todayScheduleDate();
  return Array.from({ length: daysAhead }, (_, i) => {
    const date = addDays(today, i);
    return { date, label: formatScheduleDay(date, today) };
  });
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
  /** Set when the booking comes from an agent's dashboard: this agent wins (no phone/link lookup). */
  agentId?: string | null;
  packageKey?: string | null;
  addOns?: string[];
  /** How many printed flyers when "flyers" is picked (see normalizeFlyerQuantity). */
  flyerQuantity?: number | null;
  /** Virtual twilight / staging images when picked (autoSwitch menus; default 1). */
  twilightCount?: number | null;
  stagingCount?: number | null;
  preferredTime?: string | null;
  email?: string | null;
  /** A single preferred date ("YYYY-MM-DD"); when set it replaces dates. */
  date?: string | null;
}

/** A Pacific date and hour, as an instant (the tentative booking's placeholder time). */
function pacificAt(date: string, hour: number): Date {
  const hh = String(hour).padStart(2, "0");
  const guess = new Date(`${date}T${hh}:00:00Z`);
  const p = toScheduleDateTime(guess);
  const [h, m] = p.time.split(":").map(Number);
  const dayShift = p.date < date ? 24 * 60 : 0;
  return new Date(guess.getTime() + (hour * 60 - (h * 60 + m) + dayShift) * 60_000);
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
  | { ok: true; firstName: string | null; items: { description: string; amount: number }[]; bookingId?: string }
  | { ok: false; error: string };

export async function submitBookingRequest(input: BookingRequestInput): Promise<BookingRequestResult> {
  const requested = BOOKING_SERVICES.filter((s) => input.services?.includes(s));
  const packageKey = input.packageKey?.trim() || null;
  const hasPackage = packageKey != null;
  const addOns = Array.isArray(input.addOns) ? input.addOns.filter((s): s is string => typeof s === "string") : [];
  const flyerQuantity = normalizeFlyerQuantity(input.flyerQuantity);
  const twilightCount = input.twilightCount ?? null;
  const stagingCount = input.stagingCount ?? null;
  const address = (input.address ?? "").trim().slice(0, 300);
  const name = normalizeName((input.name ?? "").trim().slice(0, 120));
  const phoneDigits = (input.phone ?? "").replace(/\D/g, "").replace(/^1(\d{10})$/, "$1");
  const notes = (input.notes ?? "").trim().slice(0, 1000) || null;
  const email = (input.email ?? "").trim().toLowerCase() || null;
  const preferred = PREFERRED_TIMES.find((t) => t.key === input.preferredTime) ?? PREFERRED_TIMES.find((t) => t.key === "any")!;
  const allowed = new Set(bookingFormDays(BOOKING_CALENDAR_DAYS).map((d) => d.date));
  const singleDate = (input.date ?? "").trim();
  const rawDates = singleDate ? [singleDate] : (input.dates ?? []);
  const dates = [...new Set(rawDates.filter((d) => allowed.has(d)))].sort();

  if (!hasPackage && requested.length === 0) return { ok: false, error: "Pick what you need." };
  if (address.length < 4) return { ok: false, error: "Enter the listing's address." };
  if (!name) return { ok: false, error: "Enter your name." };
  if (phoneDigits.length !== 10) return { ok: false, error: "Enter a 10-digit phone number." };
  if (email && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) return { ok: false, error: "Enter a valid email, or leave it blank." };
  const phone = normalizePhone(phoneDigits);

  // Booked from an agent's dashboard or signed in: that agent wins, and there
  // is no link lookup; pricing is resolved by resolveBookingPricing either way.
  const dashboardAgentId = input.agentId?.trim() || null;
  const fromDashboard = dashboardAgentId != null;
  const pricing = await resolveBookingPricing({
    p: input.p,
    a: input.a,
    agentId: dashboardAgentId,
    address,
  });
  const ctx = pricing.ctx;

  // The link's agent, unless a different agent on file owns the number typed
  // (someone they forwarded the link to): then that agent.
  let agentId: string | null = null;
  if (dashboardAgentId) {
    agentId = dashboardAgentId;
  } else {
    const [byPhone] = await db.select({ id: agents.id }).from(agents).where(eq(agents.phone, phone));
    if (byPhone) agentId = byPhone.id;
    else if (ctx?.agentId) {
      agentId = ctx.agentId;
      await db.update(agents).set({ phone }).where(and(eq(agents.id, agentId), isNull(agents.phone))).catch(() => {});
    } else agentId = await resolveAgentId(phone, name);
  }

  // Keep an email typed on the booking on file, unless someone else owns it.
  if (agentId && email) {
    await db
      .update(agents)
      .set({ email })
      .where(and(eq(agents.id, agentId), isNull(agents.email)))
      .catch(() => {});
  }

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

  const { prices, menu: pricingMenu } = pricing;
  let services: BookingService[];
  let items: { description: string; amount: number }[];
  let pickedPackageName: string | null = null;
  let pickedAddOnKeys: string[] = [];
  let pickedAddOnNames: string[] = [];
  let effectivePackageKey: string | null = null;
  if (hasPackage && packageKey) {
    const menu = buildBookingMenu({ area: pricing.area, marketKey: pricing.marketKey, prices, menu: pricingMenu });
    const offeredAddOns = new Set<string>(menu.addOns.map((a) => a.key));
    pickedAddOnKeys = [...new Set(addOns)].filter((k) => offeredAddOns.has(k));
    if (menu.autoSwitch) {
      // Derived pricing (2026-12-29 California): the server bills the cheapest
      // package for what's picked; the client's package key is only an input.
      const pick = pickFromBooking(menu, packageKey, addOns, {
        flyerQuantity,
        twilight: twilightCount,
        staging: stagingCount,
      });
      const quote = bestQuote(menu, pick);
      services = quote.services;
      if (services.length === 0) return { ok: false, error: "Pick what you need." };
      items = quote.lines;
      // À la carte reads "Photos + Floor plan" from the lines, not "Photos + floor plan + Floor plan".
      pickedPackageName = quote.packageKey === "photos" ? "Photos" : quote.packageName;
      effectivePackageKey = quote.packageKey;
      pickedAddOnNames = [
        ...quote.lines.slice(1).map((l) => l.description),
        ...(pick.socialKit && offeredAddOns.has("socialKit") ? [addOnLineDescription("socialKit", SOCIAL_KIT.name)] : []),
      ];
    } else {
      const quote = quoteBooking(menu, packageKey, addOns, flyerQuantity);
      services = quote.services;
      if (services.length === 0) return { ok: false, error: "Pick what you need." };
      items = quote.lines;
      const pkg = menu.packages.find((p) => p.key === packageKey) ?? menu.packages.find((p) => p.key === "photos") ?? menu.packages[0];
      pickedPackageName = pkg?.name ?? "Photos";
      effectivePackageKey = pkg?.key ?? packageKey;
      pickedAddOnNames = pickedAddOnKeys
        .map((key) => {
          const addOn = menu.addOns.find((a) => a.key === key);
          return addOn ? addOnLineDescription(addOn.key, addOn.name, flyerQuantity) : null;
        })
        .filter((n): n is string => Boolean(n));
    }
  } else {
    // Only what this market offers (price > 0); anything else is dropped.
    const offered = offeredBookingServices(prices);
    services = requested.filter((s) => offered.includes(s));
    if (services.length === 0) return { ok: false, error: "Pick what you need." };
    items = bookingQuote(services, prices, pricingMenu);
  }
  const dayList = dates.map(dayLabel).join(", ");
  const when = dates.length ? dayList : "any day";
  const today = toScheduleDateTime(new Date()).date;
  const preferredTimeLabel = `${preferred.label} (${preferred.hint})`;
  const preferredDaysLabel = dates.length
    ? `Preferred ${dates.length === 1 ? "day" : "days"}: ${dayList}`
    : "Preferred day: any day";
  const preferredLine = dates.length ? `${preferredDaysLabel} · ${preferredTimeLabel}.` : `${preferredDaysLabel}.`;
  const bookedWhat = pickedPackageName ? [pickedPackageName, ...pickedAddOnNames].join(" + ") : services.join(" + ");
  const requestNote = (
    hasPackage
      ? [
          `Booked ${fromDashboard ? "from dashboard" : "online"} ${today}: ${bookedWhat}.`,
          preferredLine,
          notes ? `Their note: ${notes}` : null,
          listingId ? null : `Address as typed: ${address}`,
        ]
      : [
          `Booked ${fromDashboard ? "from dashboard" : "online"} ${today}: ${services.join(" + ")}.`,
          `Days that work: ${when}.`,
          notes ? `Their note: ${notes}` : null,
          listingId ? null : `Address as typed: ${address}`,
        ]
  )
    .filter(Boolean)
    .join("\n");

  const [booking] = await db
    .insert(bookings)
    .values({
      listingId,
      address: listingId ? null : street,
      city: listingId
        ? null
        : city ?? (ctx?.area.replace(/^the\s+/i, "").replace(/\s+area$/i, "") || null),
      state: listingId ? null : state,
      contactAgentId: agentId,
      jobDate: dates.length ? pacificAt(dates[0], preferred.startHour) : null,
      dateTentative: true,
      stage: initialStage(true),
      notes: requestNote,
    })
    .returning({ id: bookings.id });
  if (!booking) return { ok: false, error: "Something went wrong. Please try again." };

  if (agentId) {
    await getOrCreateAgentDashboard(agentId).catch((err) =>
      console.error("booking request: agent dashboard failed", err),
    );
  }

  if (items.length) await db.insert(bookingLineItems).values(items.map((li) => ({ ...li, bookingId: booking.id })));

  await db.insert(bookingRequests).values({
    bookingId: booking.id,
    agentId,
    portfolioLinkId: ctx?.portfolioLinkId ?? null,
    areaSlug: ctx?.areaSlug ?? null,
    name,
    phone,
    address,
    services,
    preferredDates: dates,
    preferredTime: preferred.key,
    packageKey: effectivePackageKey,
    addOns: pickedAddOnKeys,
    flyerQuantity: pickedAddOnKeys.includes("flyers") ? flyerQuantity : null,
    email,
    notes: fromDashboard ? [notes, "(from dashboard)"].filter(Boolean).join(" ").slice(0, 1000) : notes,
  });

  if (listingId) {
    await db.update(listings).set({ status: "booked", statusChangedAt: new Date(), bookingId: booking.id }).where(eq(listings.id, listingId));
  }

  if (agentId) {
    const interactionWhat = pickedPackageName ? bookedWhat : services.join(" + ");
    const interactionWhen = hasPackage
      ? dates.length
        ? `${preferredDaysLabel} · ${preferredTimeLabel}.`
        : `Preferred day: any day · ${preferredTimeLabel}.`
      : `Days that work: ${when}.`;
    await db.insert(agentInteractions).values({
      agentId,
      listingId,
      channel: "other",
      direction: "inbound",
      note: `Booked a shoot on the booking form: ${interactionWhat} at ${address}. ${interactionWhen}${notes ? ` Note: ${notes}` : ""}`,
      source: "app",
    });
    await bumpAgentRelationshipOnMilestone(phone, name, "booked");
    await attributeBookingToSend(booking.id, agentId, new Date());
  }

  after(() => refreshBookingAirspace(booking.id));
  after(() => geocodeBooking(booking.id));

  const pushWhat = pickedPackageName
    ? bookedWhat
    : services.map((s) => s[0].toUpperCase() + s.slice(1)).join(" + ");
  const pushWhen = hasPackage
    ? dates.length
      ? `${dayList} · ${preferredTimeLabel}`
      : `any day · ${preferredTimeLabel}`
    : dates.length
      ? when
      : "any day";
  await broadcastPush({
    title: `${name} booked a shoot`,
    body: `${pushWhat} · ${address} · ${pushWhen}`,
    url: "/booked",
  }).catch((err) => console.error("booking request push failed", err));

  revalidatePath("/booked");
  revalidatePath("/agents");
  return { ok: true, firstName: name.split(/\s+/)[0] || null, items, bookingId: booking.id };
}
