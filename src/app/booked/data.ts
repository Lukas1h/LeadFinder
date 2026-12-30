import { db } from "@/db";
import { bookings, listings, agents, bookingLineItems } from "@/db/schema";
import { inArray } from "drizzle-orm";
import { estimateDriveTime } from "@/lib/driveTime";
import { loadBookingCosts } from "@/lib/finance/bookingCosts";
import { shootersByBookingId } from "@/lib/shooterReads";
import { getMarkets } from "@/lib/marketsData";
import { withDriveLines } from "@/lib/driveLines";
import type { BookingWithDetails } from "./BookedList";

/**
 * The Booked page's data, as data.
 *
 * Lifted out of page.tsx so the iPhone app's GET /bookings gets the identical
 * join — and so the "upcoming / editing / invoice sent / completed" split exists
 * once, as a plain function both the list component and the API call, rather
 * than as a useMemo the client can only run for itself.
 */

/**
 * A booking as the Booked page and the iPhone app read it, plus the showcase
 * flag (bookings.showcase) — kept beside BookedList.tsx's type rather than in
 * it, since that file is UI.
 */
export type BookingRow = BookingWithDetails & { showcase: boolean };

/** Every booking with its linked listing, contact agent and line items. */
export async function loadBookingsWithDetails(): Promise<BookingRow[]> {
  const rows = await db.select().from(bookings);

  const listingIds = [...new Set(rows.map((b) => b.listingId).filter((id): id is string => id != null))];
  const agentIds = [...new Set(rows.map((b) => b.contactAgentId).filter((id): id is string => id != null))];
  const bookingIds = rows.map((b) => b.id);

  const [mk, linkedListings, contacts, lineItems, costsFor, shooterByBookingId] = await Promise.all([
    // Drive lines for each booking's linked listing (the ListingRow card).
    getMarkets(),
    // Full rows, not a curated projection — the "view linked listing"
    // reference card (ListingRow) needs the whole thing: photo, price,
    // status, everything ListingModal shows when it's opened from there.
    listingIds.length > 0
      ? db.select().from(listings).where(inArray(listings.id, listingIds))
      : Promise.resolve([]),
    agentIds.length > 0
      ? db
          .select({ id: agents.id, name: agents.name, phone: agents.phone, lastContactedAt: agents.lastContactedAt })
          .from(agents)
          .where(inArray(agents.id, agentIds))
      : Promise.resolve([]),
    bookingIds.length > 0
      ? db
          .select({
            bookingId: bookingLineItems.bookingId,
            description: bookingLineItems.description,
            amount: bookingLineItems.amount,
          })
          .from(bookingLineItems)
          .where(inArray(bookingLineItems.bookingId, bookingIds))
      : Promise.resolve([]),
    loadBookingCosts(),
    // One query for every shooter and pay expense on the page, not one per row.
    shootersByBookingId(rows),
  ]);

  const listingById = new Map(linkedListings.map((l) => [l.id, l]));
  const contactById = new Map(contacts.map((a) => [a.id, a]));
  const lineItemsByBookingId = new Map<string, { description: string; amount: number }[]>();
  for (const item of lineItems) {
    const list = lineItemsByBookingId.get(item.bookingId) ?? [];
    list.push({ description: item.description, amount: item.amount });
    lineItemsByBookingId.set(item.bookingId, list);
  }

  return rows.map((b) => {
    const linkedListing = b.listingId ? listingById.get(b.listingId) : undefined;
    const contact = b.contactAgentId ? contactById.get(b.contactAgentId) : undefined;
    const city = linkedListing?.city ?? b.city;
    const { costs, driveHours } = costsFor(b.id);
    const state = linkedListing?.state ?? b.state;
    return {
      id: b.id,
      listingId: b.listingId,
      // The agents row this booking's contact is, so the app can jump from a
      // booking straight to the agent — the web reads it off the card's own
      // dialog instead.
      contactAgentId: b.contactAgentId,
      address: linkedListing?.address ?? b.address,
      city,
      state,
      listing: linkedListing ? withDriveLines(linkedListing, mk) : null,
      jobDate: b.jobDate,
      dateTentative: b.dateTentative,
      // The one source of truth for where the booking is (see lib/bookingStages).
      stage: b.stage,
      lockboxCode: b.lockboxCode,
      notes: b.notes,
      invoiceNote: b.invoiceNote,
      completedAt: b.completedAt,
      shotAt: b.shotAt,
      invoiceSentAt: b.invoiceSentAt,
      editingHours: b.editingHours,
      shootingHours: b.shootingHours,
      logisticsHours: b.logisticsHours,
      driveHours,
      costs,
      createdAt: b.createdAt,
      contactName: contact?.name ?? null,
      contactPhone: contact?.phone ?? null,
      contactLastContactedAt: contact?.lastContactedAt ?? null,
      lineItems: lineItemsByBookingId.get(b.id) ?? [],
      driveTime: city ? estimateDriveTime(city) : null,
      invoiceNumber: b.invoiceNumber,
      invoicedAt: b.invoicedAt,
      dropboxFolderLink: b.dropboxFolderLink,
      dropboxUploadLink: b.dropboxUploadLink,
      dropboxUploadPath: b.dropboxUploadPath,
      galleryToken: b.galleryToken,
      shareToken: b.shareToken,
      stagingRequestsEnabled: b.stagingRequestsEnabled,
      hidePayOnline: b.hidePayOnline,
      showcase: b.showcase,
      squareInvoiceUrl: b.squareInvoiceUrl,
      paidAt: b.paidAt,
      paidVia: b.paidVia,
      titusStatus: b.titusStatus,
      titusApplication: b.titusApplication,
      airspace: b.airspace,
      airspaceCheckedAt: b.airspaceCheckedAt,
      shooter: shooterByBookingId.get(b.id) ?? null,
    };
  });
}

export interface GroupedBookings {
  /** Still to shoot: tentative + scheduled. The iPhone app reads this list as "everything still to shoot". */
  upcoming: BookingWithDetails[];
  /** The part of `upcoming` whose date isn't settled, longest since he was last in touch first: the one to chase is on top. */
  tentative: BookingWithDetails[];
  /** The day is settled, not shot yet. Soonest job first. */
  scheduled: BookingWithDetails[];
  /** Shot, no invoice out yet: the photos are still being edited. Longest-waiting first. */
  editing: BookingWithDetails[];
  /** Invoice sent, not yet paid — longest-waiting first, so the one to chase is on top. */
  waiting: BookingWithDetails[];
  completed: BookingWithDetails[];
}

/**
 * The split BookedList renders, as a plain function so the API can
 * return the same buckets instead of re-deciding what "waiting" means.
 * Every booking lands in exactly one stage bucket (see lib/bookingStages);
 * `upcoming` is just the first two put together.
 */
export function groupBookings(bookings: BookingWithDetails[]): GroupedBookings {
  const at = (d: Date | null | undefined) => d?.getTime() ?? 0;
  const lastTouch = (b: BookingWithDetails) => at(b.contactLastContactedAt ?? b.createdAt);

  // Soonest job first; a booking with no job date yet sinks to the bottom.
  const byJobDate = (a: BookingWithDetails, b: BookingWithDetails) => {
    if (!a.jobDate && !b.jobDate) return at(b.createdAt) - at(a.createdAt);
    if (!a.jobDate) return 1;
    if (!b.jobDate) return -1;
    return a.jobDate.getTime() - b.jobDate.getTime();
  };

  const tentative = bookings
    .filter((b) => b.stage === "tentative")
    .sort((a, b) => lastTouch(a) - lastTouch(b));
  const scheduled = bookings.filter((b) => b.stage === "scheduled").sort(byJobDate);
  const upcoming = bookings
    .filter((b) => b.stage === "tentative" || b.stage === "scheduled")
    .sort(byJobDate);
  const editing = bookings
    .filter((b) => b.stage === "editing")
    .sort((a, b) => at(a.shotAt ?? a.createdAt) - at(b.shotAt ?? b.createdAt));
  const waiting = bookings
    .filter((b) => b.stage === "invoice_sent")
    .sort((a, b) => at(a.invoiceSentAt ?? a.createdAt) - at(b.invoiceSentAt ?? b.createdAt));
  const completed = bookings
    .filter((b) => b.stage === "completed")
    .sort((a, b) => at(b.paidAt ?? b.completedAt ?? b.createdAt) - at(a.paidAt ?? a.completedAt ?? a.createdAt));
  return { upcoming, tentative, scheduled, editing, waiting, completed };
}
