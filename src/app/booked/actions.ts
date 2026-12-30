"use server";

import { randomBytes } from "crypto";
import { db } from "@/db";
import { bookings, bookingLineItems, listings, agents, galleryViews, type GalleryEvent, type NewBookingLineItem } from "@/db/schema";
import {
  advanceBookingTo,
  applyDateTentative,
  initialStage,
  reopenBookingStage,
  setBookingStage,
} from "@/lib/bookingStage";
import { eq, inArray, desc } from "drizzle-orm";
import { revalidatePath } from "next/cache";
import { after } from "next/server";
import { cancelOpenTitusCheckout } from "@/lib/titus/service";
import { normalizePhone, normalizeName } from "@/lib/normalize";
import { bumpAgentRelationshipOnMilestone, resolveSendOutcome } from "@/app/actions";
import { attributeBookingToSend } from "@/lib/agentIdentity";
import { estimateDriveTime } from "@/lib/driveTime";
import { refreshBookingAirspace } from "@/lib/airspace";
import { geocodeBooking } from "@/lib/geocode";
import { loadBookingCosts } from "@/lib/finance/bookingCosts";
import { shootersByBookingId } from "@/lib/shooterReads";
import { getMarkets } from "@/lib/marketsData";
import { withDriveLines } from "@/lib/driveLines";
import { parseUserAgent } from "@/lib/galleryViews";
import { getOrAssignInvoiceNumber } from "@/lib/invoice";
import { cancelSquareInvoice, syncSquareInvoice } from "@/lib/squareInvoice";
import { listGalleryMedia } from "@/lib/dropbox";
import { queueBookingVideos } from "@/lib/youtube/links";
import { getOrCreateAgentDashboard } from "@/lib/agentDashboard";
import { CARD_PHOTOS, listingCardPhotoNames } from "@/lib/listingCardPhotos";
import type { BookingWithDetails } from "./BookedList";
import type { BookingRow } from "./data";

export interface BookingLineItemInput {
  description: string;
  amount: number;
}

export interface CreateBookingInput {
  // Set when booking an existing lead (from the pipeline or a listing's
  // detail modal); omitted for a job typed in from a cold call, where
  // address/city/state below are the only record of where it is.
  listingId?: string | null;
  address?: string | null;
  city?: string | null;
  state?: string | null;
  contactName: string;
  contactPhone: string;
  jobDate: Date | null;
  /** The day isn't settled yet (bookings.dateTentative). Omitted = no on create, unchanged on update. */
  dateTentative?: boolean;
  lockboxCode: string | null;
  notes: string | null;
  invoiceNote: string | null;
  lineItems: BookingLineItemInput[];
}

export interface CreateBookingResult {
  error?: string;
}

// Same editable fields as creation, minus listingId — a booking's linked
// property doesn't change after the fact; reshoot the same listing by
// creating a new booking instead (see createBooking's doc comment).
// address/city/state only matter for a booking with no linked listing —
// harmless to send/store them otherwise, since display always prefers the
// linked listing's own fields (see page.tsx).
export interface UpdateBookingInput {
  address?: string | null;
  city?: string | null;
  state?: string | null;
  contactName: string;
  contactPhone: string;
  jobDate: Date | null;
  /** The day isn't settled yet (bookings.dateTentative). Omitted = no on create, unchanged on update. */
  dateTentative?: boolean;
  lockboxCode: string | null;
  notes: string | null;
  invoiceNote: string | null;
  lineItems: BookingLineItemInput[];
  // The Dropbox folder the shoot's photos were delivered into — see
  // GallerySection.tsx and src/lib/dropbox.ts for how this becomes a
  // client-facing gallery. Doesn't touch galleryToken; see
  // getOrAssignGalleryToken below.
  dropboxFolderLink: string;
  completion: CompletionInfo;
}

/**
 * Hours recorded when a booking is completed. Null = not recorded. Drive time
 * and the job's costs aren't here: they come from its trips and expenses.
 */
export interface CompletionInfo {
  editingHours: number | null;
  shootingHours: number | null;
  logisticsHours: number | null;
}

/**
 * Looks up an existing agent by phone, or creates a bare one — distinct
 * from touchAgentContact (src/app/actions.ts), which is specifically for
 * "we just contacted this agent about a listing" and always overwrites
 * lastContactedAt/name on conflict. A booking's contact shouldn't clobber
 * an existing agent's info just because Lukas retyped their name slightly
 * differently while filling out the form.
 */
async function findOrCreateAgentByPhone(phone: string, name: string): Promise<string | null> {
  const normalizedPhone = normalizePhone(phone);
  if (!normalizedPhone) return null;

  const [existing] = await db.select({ id: agents.id }).from(agents).where(eq(agents.phone, normalizedPhone));
  if (existing) return existing.id;

  const [row] = await db
    .insert(agents)
    .values({ phone: normalizedPhone, name: name.trim() ? normalizeName(name) : null })
    .returning({ id: agents.id });
  return row?.id ?? null;
}

/**
 * Creates a booking (+ its line items), and if it's tied to a listing,
 * marks that listing booked and points its bookingId here — the single
 * entry point for both "Mark booked" on a lead and a standalone cold-call
 * booking with no listing at all. Reuses the same agent-relationship-bump
 * and send-outcome-attribution side effects updateListingStatus already
 * does for other transitions, since this replaces that path for "booked."
 */
export async function createBooking(input: CreateBookingInput): Promise<CreateBookingResult> {
  if (!input.listingId && !input.city?.trim()) {
    return { error: "Enter at least a city for a booking with no linked listing" };
  }

  const contactAgentId =
    input.contactName.trim() || input.contactPhone.trim()
      ? await findOrCreateAgentByPhone(input.contactPhone, input.contactName)
      : null;

  const [booking] = await db
    .insert(bookings)
    .values({
      listingId: input.listingId ?? null,
      address: input.listingId ? null : input.address?.trim() || null,
      city: input.listingId ? null : input.city?.trim() || null,
      state: input.listingId ? null : input.state?.trim() || null,
      contactAgentId,
      jobDate: input.jobDate,
      dateTentative: input.dateTentative ?? false,
      stage: initialStage(input.dateTentative ?? false),
      lockboxCode: input.lockboxCode?.trim() || null,
      notes: input.notes?.trim() || null,
      invoiceNote: input.invoiceNote?.trim() || null,
    })
    .returning({ id: bookings.id });

  if (!booking) return { error: "Couldn't create the booking — try again." };

  if (contactAgentId) {
    await getOrCreateAgentDashboard(contactAgentId).catch((err) =>
      console.error("createBooking: agent dashboard failed", err),
    );
  }

  // Is the drone allowed there without ATC authorization? A few seconds of
  // map lookups, so after the response: saving stays instant.
  after(() => refreshBookingAirspace(booking.id));
  // The booking's map position, for the "Shot one near you" feed.
  after(() => geocodeBooking(booking.id));

  // Credit the outreach that won the job, so a preset variant gets the revenue
  // it actually produced — see attributeBookingToSend.
  await attributeBookingToSend(booking.id, contactAgentId, input.jobDate ?? new Date());

  const validLineItems: NewBookingLineItem[] = input.lineItems
    .filter((li) => li.description.trim() && Number.isFinite(li.amount))
    .map((li) => ({ bookingId: booking.id, description: li.description.trim(), amount: li.amount }));
  if (validLineItems.length > 0) {
    await db.insert(bookingLineItems).values(validLineItems);
  }

  // Booking someone is itself a relationship milestone — bump it whenever
  // there's a contact, not just when the booking happens to be tied to a
  // listing (a cold-call booking with no listing still books a real agent).
  if (contactAgentId) {
    await bumpAgentRelationshipOnMilestone(input.contactPhone.trim() || null, input.contactName.trim() || null, "booked");
  }

  if (input.listingId) {
    const now = new Date();
    await db
      .update(listings)
      .set({ status: "booked", statusChangedAt: now, bookingId: booking.id })
      .where(eq(listings.id, input.listingId));
    await resolveSendOutcome(input.listingId, "booked");
  }

  revalidatePath("/");
  revalidatePath("/booked");
  revalidatePath("/messaging");
  revalidatePath("/agents");

  return {};
}

/**
 * Edits an existing booking in place — the "click a booking card" flow.
 * Line items are fully replaced rather than diffed against the form's
 * local rows, same reasoning as createBooking: far simpler than tracking
 * which rows are new/edited/removed, and a booking has few enough line
 * items that this is cheap.
 */
export async function updateBooking(bookingId: string, input: UpdateBookingInput): Promise<CreateBookingResult> {
  const contactAgentId =
    input.contactName.trim() || input.contactPhone.trim()
      ? await findOrCreateAgentByPhone(input.contactPhone, input.contactName)
      : null;

  await db
    .update(bookings)
    .set({
      address: input.address?.trim() || null,
      city: input.city?.trim() || null,
      state: input.state?.trim() || null,
      contactAgentId,
      jobDate: input.jobDate,
      lockboxCode: input.lockboxCode?.trim() || null,
      notes: input.notes?.trim() || null,
      invoiceNote: input.invoiceNote?.trim() || null,
      dropboxFolderLink: input.dropboxFolderLink.trim() || null,
      ...input.completion,
    })
    .where(eq(bookings.id, bookingId));

  // The date-tentative checkbox moves the booking between tentative and
  // scheduled — only through the stage writer, so its timestamps stay in step
  // (it's a no-op once the job has been shot).
  if (input.dateTentative != null) await applyDateTentative(bookingId, input.dateTentative);

  // Re-checks the airspace only if the address changed (see refreshBookingAirspace).
  after(() => refreshBookingAirspace(bookingId));
  // Re-geocoding always is fine: one cheap lookup, and it keeps the map
  // position right when the address or linked listing changed.
  after(() => geocodeBooking(bookingId));

  await db.delete(bookingLineItems).where(eq(bookingLineItems.bookingId, bookingId));
  const validLineItems: NewBookingLineItem[] = input.lineItems
    .filter((li) => li.description.trim() && Number.isFinite(li.amount))
    .map((li) => ({ bookingId, description: li.description.trim(), amount: li.amount }));
  if (validLineItems.length > 0) {
    await db.insert(bookingLineItems).values(validLineItems);
  }

  // A Square copy follows the edit right away, so the gallery's "Pay online"
  // never charges the old total (a no-op when nothing on the invoice changed).
  after(async () => {
    const [row] = await db.select({ squareInvoiceId: bookings.squareInvoiceId }).from(bookings).where(eq(bookings.id, bookingId));
    if (row?.squareInvoiceId) await syncSquareInvoice(bookingId).catch((err) => console.error("Square invoice sync failed", err));
  });

  revalidatePath("/booked");
  revalidatePath("/messaging");
  revalidatePath("/agents");

  return {};
}

/**
 * Single-booking fetch with the same joined shape page.tsx builds in bulk
 * for the /booked list — used to lazily load a booking's details for the
 * little reference card on a listing's detail modal (BookingRow), so that
 * card doesn't need every listing page load to eagerly join bookings.
 */
export async function getBookingWithDetails(bookingId: string): Promise<BookingRow | null> {
  const [booking] = await db.select().from(bookings).where(eq(bookings.id, bookingId));
  if (!booking) return null;

  const [mk, linkedListing, contact, lineItems, costsFor, shooter] = await Promise.all([
    getMarkets(),
    booking.listingId
      ? db.select().from(listings).where(eq(listings.id, booking.listingId)).then((r) => r[0] ?? null)
      : Promise.resolve(null),
    booking.contactAgentId
      ? db
          .select({ name: agents.name, phone: agents.phone, lastContactedAt: agents.lastContactedAt })
          .from(agents)
          .where(eq(agents.id, booking.contactAgentId))
          .then((r) => r[0] ?? null)
      : Promise.resolve(null),
    db
      .select({ description: bookingLineItems.description, amount: bookingLineItems.amount })
      .from(bookingLineItems)
      .where(eq(bookingLineItems.bookingId, bookingId)),
    loadBookingCosts(),
    shootersByBookingId([booking]).then((map) => map.get(booking.id) ?? null),
  ]);

  const city = linkedListing?.city ?? booking.city;
  const { costs, driveHours } = costsFor(booking.id);
  const state = linkedListing?.state ?? booking.state;

  return {
    id: booking.id,
    listingId: booking.listingId,
    contactAgentId: booking.contactAgentId,
    showcase: booking.showcase,
    address: linkedListing?.address ?? booking.address,
    city,
    state,
    listing: linkedListing ? withDriveLines(linkedListing, mk) : null,
    jobDate: booking.jobDate,
    dateTentative: booking.dateTentative,
    stage: booking.stage,
    lockboxCode: booking.lockboxCode,
    notes: booking.notes,
    invoiceNote: booking.invoiceNote,
    completedAt: booking.completedAt,
    shotAt: booking.shotAt,
    invoiceSentAt: booking.invoiceSentAt,
    editingHours: booking.editingHours,
    shootingHours: booking.shootingHours,
    logisticsHours: booking.logisticsHours,
    driveHours,
    costs,
    createdAt: booking.createdAt,
    contactName: contact?.name ?? null,
    contactPhone: contact?.phone ?? null,
    contactLastContactedAt: contact?.lastContactedAt ?? null,
    lineItems,
    driveTime: city ? estimateDriveTime(city) : null,
    invoiceNumber: booking.invoiceNumber,
    invoicedAt: booking.invoicedAt,
    dropboxFolderLink: booking.dropboxFolderLink,
    dropboxUploadLink: booking.dropboxUploadLink,
    dropboxUploadPath: booking.dropboxUploadPath,
    galleryToken: booking.galleryToken,
    shareToken: booking.shareToken,
    stagingRequestsEnabled: booking.stagingRequestsEnabled,
    hidePayOnline: booking.hidePayOnline,
    squareInvoiceUrl: booking.squareInvoiceUrl,
    paidAt: booking.paidAt,
    paidVia: booking.paidVia,
    titusStatus: booking.titusStatus,
    titusApplication: booking.titusApplication,
    airspace: booking.airspace,
    airspaceCheckedAt: booking.airspaceCheckedAt,
    shooter,
  };
}

/**
 * Every booking this agent has been the contact on, newest first — powers
 * the "Bookings" section (and count) on AgentDetailDialog, same joined
 * shape as getBookingWithDetails but for the whole set at once instead of
 * one bookingId. contactName/contactPhone are just this agent's own info,
 * fetched once rather than per row.
 */
export async function getAgentBookings(agentId: string): Promise<BookingWithDetails[]> {
  const rows = await db
    .select()
    .from(bookings)
    .where(eq(bookings.contactAgentId, agentId))
    .orderBy(desc(bookings.createdAt));
  if (rows.length === 0) return [];

  const listingIds = [...new Set(rows.map((b) => b.listingId).filter((id): id is string => id != null))];
  const bookingIds = rows.map((b) => b.id);

  const [mk, linkedListings, lineItems, [agent], costsFor, shooterByBookingId] = await Promise.all([
    getMarkets(),
    listingIds.length > 0
      ? db.select().from(listings).where(inArray(listings.id, listingIds))
      : Promise.resolve([]),
    db
      .select({
        bookingId: bookingLineItems.bookingId,
        description: bookingLineItems.description,
        amount: bookingLineItems.amount,
      })
      .from(bookingLineItems)
      .where(inArray(bookingLineItems.bookingId, bookingIds)),
    db
      .select({ name: agents.name, phone: agents.phone, lastContactedAt: agents.lastContactedAt })
      .from(agents)
      .where(eq(agents.id, agentId)),
    loadBookingCosts(),
    shootersByBookingId(rows),
  ]);

  const listingById = new Map(linkedListings.map((l) => [l.id, l]));
  const lineItemsByBookingId = new Map<string, { description: string; amount: number }[]>();
  for (const item of lineItems) {
    const list = lineItemsByBookingId.get(item.bookingId) ?? [];
    list.push({ description: item.description, amount: item.amount });
    lineItemsByBookingId.set(item.bookingId, list);
  }

  return rows.map((b) => {
    const linkedListing = b.listingId ? listingById.get(b.listingId) : undefined;
    const city = linkedListing?.city ?? b.city;
    const state = linkedListing?.state ?? b.state;
    return {
      id: b.id,
      listingId: b.listingId,
      contactAgentId: b.contactAgentId,
      address: linkedListing?.address ?? b.address,
      city,
      state,
      listing: linkedListing ? withDriveLines(linkedListing, mk) : null,
      jobDate: b.jobDate,
      dateTentative: b.dateTentative,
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
      ...costsFor(b.id),
      createdAt: b.createdAt,
      contactName: agent?.name ?? null,
      contactPhone: agent?.phone ?? null,
      contactLastContactedAt: agent?.lastContactedAt ?? null,
      driveTime: city ? estimateDriveTime(city) : null,
      lineItems: lineItemsByBookingId.get(b.id) ?? [],
      invoiceNumber: b.invoiceNumber,
      invoicedAt: b.invoicedAt,
      dropboxFolderLink: b.dropboxFolderLink,
      dropboxUploadLink: b.dropboxUploadLink,
      dropboxUploadPath: b.dropboxUploadPath,
      galleryToken: b.galleryToken,
      shareToken: b.shareToken,
      stagingRequestsEnabled: b.stagingRequestsEnabled,
      hidePayOnline: b.hidePayOnline,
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

/**
 * Assigns this booking's client-gallery token the first time it's
 * requested, then never again — same assign-lazily-never-reassign shape as
 * getOrAssignInvoiceNumber (src/app/api/bookings/[id]/invoice/route.ts), so
 * re-opening "Get client gallery link" always returns the same URL instead
 * of silently breaking one already sent to a client.
 */
/** Hides or shows "Pay online" on the booking's gallery and invoice. */
export async function setHidePayOnline(bookingId: string, hidden: boolean): Promise<void> {
  await db.update(bookings).set({ hidePayOnline: hidden }).where(eq(bookings.id, bookingId));
  revalidatePath("/booked");
}

/**
 * For the "Highlight photos" picker: every delivered photo in the booking's
 * Dropbox folder, the ones it has picked, and what its card shows now.
 */
export async function getBookingHighlightPhotos(
  bookingId: string
): Promise<{ photos: string[]; picked: string[]; shown: string[] } | { error: string }> {
  const [booking] = await db
    .select({ link: bookings.dropboxFolderLink, highlights: bookings.highlightPhotos })
    .from(bookings)
    .where(eq(bookings.id, bookingId));
  if (!booking?.link) return { error: "This booking has no gallery folder yet." };
  try {
    const [{ photos }, shown] = await Promise.all([listGalleryMedia(booking.link), listingCardPhotoNames(booking.link, booking.highlights)]);
    return { photos: photos.map((p) => p.name), picked: booking.highlights ?? [], shown };
  } catch (err) {
    console.error("highlight photos: listing the folder failed", err);
    return { error: "Couldn't read the Dropbox folder." };
  }
}

/** Saves the photos (in order) this booking's "Recent listings" card shows; empty = back to the automatic spread. */
export async function setBookingHighlightPhotos(bookingId: string, names: string[]): Promise<void> {
  const clean = [...new Set(names.filter((n) => typeof n === "string" && n.length > 0))].slice(0, CARD_PHOTOS);
  await db.update(bookings).set({ highlightPhotos: clean.length ? clean : null }).where(eq(bookings.id, bookingId));
  revalidatePath("/booked");
}

/**
 * Marks the shoot as one worth showing other agents (bookings.showcase): cold
 * follow-ups near it pitch it, and the portfolio page built for the reply
 * leads with it.
 */
export async function setBookingShowcase(bookingId: string, showcase: boolean): Promise<void> {
  await db.update(bookings).set({ showcase }).where(eq(bookings.id, bookingId));
  revalidatePath("/booked");
}

/** Turns the client gallery's "Request virtual staging" button on or off. */
export async function setStagingRequestsEnabled(bookingId: string, enabled: boolean): Promise<void> {
  await db.update(bookings).set({ stagingRequestsEnabled: enabled }).where(eq(bookings.id, bookingId));
  revalidatePath("/booked");
}

/**
 * The gallery's share link token (bookings.shareToken), made the first time
 * it's asked for: the same gallery for people who aren't the client, with
 * no invoice or payment. Never reassigned, like the client's token.
 */
export async function getOrAssignShareToken(bookingId: string): Promise<string> {
  const [existing] = await db.select({ shareToken: bookings.shareToken }).from(bookings).where(eq(bookings.id, bookingId));
  if (existing?.shareToken) return existing.shareToken;
  const token = randomBytes(24).toString("base64url");
  await db.update(bookings).set({ shareToken: token }).where(eq(bookings.id, bookingId));
  revalidatePath("/booked");
  return token;
}

export async function getOrAssignGalleryToken(bookingId: string): Promise<string> {
  const [existing] = await db.select({ galleryToken: bookings.galleryToken }).from(bookings).where(eq(bookings.id, bookingId));
  if (existing?.galleryToken) return existing.galleryToken;

  // 24 random bytes (base64url) — unguessable, and distinct from this
  // booking's own uuid so the client-facing URL can't be used to look up
  // the rest of the booking (line items, lockbox code, notes).
  const token = randomBytes(24).toString("base64url");
  await db.update(bookings).set({ galleryToken: token }).where(eq(bookings.id, bookingId));
  // A freshly delivered gallery may have videos waiting to go to YouTube.
  after(() => queueBookingVideos(bookingId));
  // Making the gallery is what puts the invoice in front of the client, so the
  // booking moves to "invoice sent" (never backwards, and never on a re-open).
  await advanceBookingTo(bookingId, "invoice_sent");
  revalidatePath("/booked");
  return token;
}

export type PayLinkResult = { url: string } | { error: string };

/**
 * The booking's "Copy pay link": its invoice's Square payment page, invoicing
 * the booking first if it hasn't been yet. Same sync as opening the invoice
 * (lib/squareInvoice.ts), so the link always charges the current total.
 */
export async function getOrCreatePayLink(bookingId: string): Promise<PayLinkResult> {
  const booking = await getBookingWithDetails(bookingId);
  if (!booking) return { error: "Booking not found" };
  if (booking.paidAt) return { error: "Already paid online" };
  if (booking.lineItems.reduce((sum, li) => sum + li.amount, 0) <= 0) return { error: "Add line items first" };

  await getOrAssignInvoiceNumber(bookingId, booking.invoiceNumber);
  try {
    const square = await syncSquareInvoice(bookingId);
    revalidatePath("/booked");
    if (square.paid) return { error: "Already paid online" };
    if (!square.url) return { error: "Square isn't set up (SQUARE_ACCESS_TOKEN / SQUARE_LOCATION_ID)" };
    return { url: square.url };
  } catch (err) {
    console.error("Square invoice sync failed", err);
    return { error: err instanceof Error ? err.message : "Couldn't make the Square invoice" };
  }
}

export type AirspaceRecheckResult = { summary: string } | { error: string };

/** "Check again" in the booking's detail view: runs the airspace check now, even if the address hasn't changed. */
export async function recheckBookingAirspace(bookingId: string): Promise<AirspaceRecheckResult> {
  const check = await refreshBookingAirspace(bookingId, { force: true });
  revalidatePath("/booked");
  if (!check) return { error: "Couldn't check the airspace. Is there a street address? Try again in a minute." };
  return { summary: check.summary };
}

/**
 * Clears this booking's assigned invoice number/date — for a mistakenly
 * created or since-voided invoice. Numbers are never reused (matches how
 * paper invoice numbering already works): the next "Create invoice" click
 * assigns a fresh, higher number via getOrAssignInvoiceNumber, it doesn't
 * bring this one back.
 */
export async function deleteBookingInvoice(bookingId: string) {
  // Its Square copy goes too, so the old "Pay Online" can't still be paid.
  await cancelSquareInvoice(bookingId).catch((err) => console.error("Square invoice cancel failed", err));
  await db.update(bookings).set({ invoiceNumber: null, invoicedAt: null }).where(eq(bookings.id, bookingId));
  revalidatePath("/booked");
}

/** "Mark paid": the job is done and the money is in (completed means paid). Records the job's hours in the same write. */
export async function markBookingCompleted(bookingId: string, completion: CompletionInfo) {
  await setBookingStage(bookingId, "completed", completion);
  // Paid another way: an open Titus pay-at-close checkout mustn't take it again.
  after(() => cancelOpenTitusCheckout(bookingId));
  revalidatePath("/booked");
  revalidatePath("/agents");
}

/** Shot, photos still being edited: moves the booking into "Editing" until the invoice goes out. */
export async function markBookingShot(bookingId: string) {
  await setBookingStage(bookingId, "editing");
  revalidatePath("/booked");
  revalidatePath("/agents");
}

/** Moves a booking into "Waiting for payment" — it isn't completed until it's paid. */
export async function markInvoiceSent(bookingId: string) {
  await setBookingStage(bookingId, "invoice_sent");
  revalidatePath("/booked");
  revalidatePath("/agents");
}

/** The agent settled the day: tentative → scheduled. A no-op once the job is past that. */
export async function confirmBookingDate(bookingId: string) {
  await setBookingStage(bookingId, "scheduled");
  revalidatePath("/booked");
  revalidatePath("/agents");
}

/** Steps a booking back one state: Completed → Invoice sent → Editing → Scheduled → Tentative. */
export async function reopenBooking(bookingId: string) {
  await reopenBookingStage(bookingId);
  revalidatePath("/booked");
  revalidatePath("/agents");
}

/**
 * Cancels a booking outright — deletes it (its line items cascade). If it
 * was the listing's current booking, clears that pointer so nothing
 * references a deleted row, and if the listing's status was still
 * "booked", reverts it to "saved" (same target reopening a booking uses) —
 * not "new", which is reserved for brand-new leads Lukas hasn't
 * looked at yet, not ones he's already worked all the way to booked.
 * Leaves the status alone if it had already moved on (e.g. Lukas
 * reopened/requoted it himself since booking) — deleting the booking
 * shouldn't silently override work done after it.
 */
export async function deleteBooking(bookingId: string) {
  const [booking] = await db.select({ listingId: bookings.listingId }).from(bookings).where(eq(bookings.id, bookingId));

  // Must clear the listing's bookingId pointer (if any) before deleting the
  // booking row it references — listings.booking_id has no ON DELETE
  // clause, so deleting first trips the FK constraint.
  if (booking?.listingId) {
    const [listing] = await db
      .select({ status: listings.status, bookingId: listings.bookingId })
      .from(listings)
      .where(eq(listings.id, booking.listingId));

    if (listing?.bookingId === bookingId) {
      await db
        .update(listings)
        .set({
          bookingId: null,
          ...(listing.status === "booked" ? { status: "saved", statusChangedAt: new Date() } : {}),
        })
        .where(eq(listings.id, booking.listingId));
    }
  }

  await db.delete(bookings).where(eq(bookings.id, bookingId));

  revalidatePath("/");
  revalidatePath("/booked");
  revalidatePath("/messaging");
  revalidatePath("/agents");
}

export interface GalleryActivityItem {
  id: string;
  event: GalleryEvent;
  detail: string | null;
  at: Date;
  ip: string | null;
  location: string | null;
  device: string;
  browser: string;
  isPreview: boolean;
}

/** The client gallery's open/download log for BookingDetailDialog, newest first. */
export async function getGalleryActivity(bookingId: string): Promise<GalleryActivityItem[]> {
  const rows = await db
    .select()
    .from(galleryViews)
    .where(eq(galleryViews.bookingId, bookingId))
    .orderBy(desc(galleryViews.at))
    .limit(100);
  return rows.map((r) => ({
    id: r.id,
    event: r.event,
    detail: r.detail,
    at: r.at,
    ip: r.ip,
    location: [r.city, r.region, r.country && r.country !== "US" ? r.country : null].filter(Boolean).join(", ") || null,
    ...parseUserAgent(r.userAgent),
  }));
}
