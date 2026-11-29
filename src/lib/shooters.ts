/**
 * Subcontracted photographers ("shooters") on bookings. Portland jobs go to
 * one; Lukas still does the editing. A booking carries the name and what he
 * agreed to pay (bookings.shooterPay, whole dollars like line items), and once
 * it's paid, bookings.shooterExpenseId points at the "Subcontractors" expense
 * that records the payment (see lib/finance/categories) — which is what takes
 * the pay off the job's profit and onto the shooter's year total for the 1099.
 *
 * The forms, the phone API and the MCP tools all go through here so a payment
 * is always logged the same way.
 */

import { and, asc, eq, inArray, isNull, sql } from "drizzle-orm";
import { revalidatePath } from "next/cache";
export { shootersByBookingId, listShooters, type BookingShooter, type ShooterOption } from "./shooterReads";
export { defaultShooterPay } from "./shooterPay";
import { defaultShooterPay } from "./shooterPay";
import { db } from "@/db";
import { bookingLineItems, bookings, expenses, listings, shooters, type ShooterRates } from "@/db/schema";
import type { BookingStage } from "@/lib/bookingStages";
import { pacificDate } from "@/lib/finance/math";
import { writeExpense, type ExpenseInput } from "@/lib/finance/writes";
import { after } from "next/server";
import { ensureUploadToken, prepareBookingUploadFolder } from "@/lib/mediaUploads";
import { normalizePhone } from "@/lib/normalize";
import { editorCost } from "@/lib/markets";


/** The address a "Shoot at ..." expense description uses: the linked listing's, else the booking's. */
function shootAddress(row: { address: string | null; city: string | null; listingAddress: string | null; listingCity: string | null }) {
  return row.listingAddress ?? row.address ?? row.city ?? row.listingCity ?? null;
}

async function loadBookingShooterRow(bookingId: string) {
  const [row] = await db
    .select({
      id: bookings.id,
      shooterId: bookings.shooterId,
      shooterPay: bookings.shooterPay,
      shooterExpenseId: bookings.shooterExpenseId,
      uploadToken: bookings.uploadToken,
      address: bookings.address,
      city: bookings.city,
      listingAddress: listings.address,
      listingCity: listings.city,
    })
    .from(bookings)
    .leftJoin(listings, eq(listings.id, bookings.listingId))
    .where(eq(bookings.id, bookingId));
  return row ?? null;
}

/**
 * Finds a shooter by name (case-insensitive, trimmed), or adds a new one. The
 * phone is only touched when the caller sends one (undefined = leave it): the
 * name + pay callers (MCP, the phone app) don't know it.
 *
 * Their rate card comes back too, so a job with no pay given can default to it
 * (defaultShooterPay below).
 */
async function findOrCreateShooter(
  name: string,
  phone?: string | null
): Promise<{ id: string; name: string; rates: ShooterRates }> {
  const clean = name.trim();
  const nextPhone = phone === undefined ? undefined : phone?.trim() ? normalizePhone(phone) : null;

  const [existing] = await db
    .select({ id: shooters.id, name: shooters.name, phone: shooters.phone, rates: shooters.rates })
    .from(shooters)
    .where(sql`lower(${shooters.name}) = ${clean.toLowerCase()}`)
    .limit(1);
  if (existing) {
    if (nextPhone !== undefined && nextPhone !== existing.phone) {
      await db.update(shooters).set({ phone: nextPhone }).where(eq(shooters.id, existing.id));
    }
    return existing;
  }

  // onConflictDoNothing so two saves of a new name at once can't blow up on the
  // unique constraint; the loser just reads the row the winner made.
  const [created] = await db
    .insert(shooters)
    .values({ name: clean, phone: nextPhone ?? null })
    .onConflictDoNothing()
    .returning({ id: shooters.id, name: shooters.name, rates: shooters.rates });
  if (created) return created;

  const [row] = await db
    .select({ id: shooters.id, name: shooters.name, rates: shooters.rates })
    .from(shooters)
    .where(sql`lower(${shooters.name}) = ${clean.toLowerCase()}`)
    .limit(1);
  return row;
}

// defaultShooterPay (rate card + line items → pay) now lives in its own module,
// lib/shooterPay.ts, so the client-side booking dialog can prefill a picked
// shooter's pay with it; re-exported above.

/** The Booked page and Finances both show shooter money, so both refresh. */
function revalidateShooterPaths() {
  revalidatePath("/booked");
  revalidatePath("/finances");
}

/**
 * Attaches a shooter (and their pay and phone) to a booking, or clears it with
 * a null / blank name. Clearing also deletes the pay expense if one was
 * already logged, so the job's costs follow the booking back to "Lukas shot
 * it" — but keeps the Dropbox upload link, since the files are already in it.
 *
 * Once the pay has been logged, changing the shooter or the amount updates
 * that same expense rather than leaving a stale amount (or the wrong vendor)
 * on the books.
 */
export async function setBookingShooter(
  bookingId: string,
  input: { name: string; pay: number | null; phone?: string | null } | null
): Promise<{ error?: string }> {
  const booking = await loadBookingShooterRow(bookingId);
  if (!booking) return { error: "No booking with that id" };

  const name = input?.name.trim() ?? "";
  if (!name) {
    if (booking.shooterExpenseId) await db.delete(expenses).where(eq(expenses.id, booking.shooterExpenseId));
    const [ed] = await db.select({ id: bookings.editorExpenseId }).from(bookings).where(eq(bookings.id, bookingId));
    if (ed?.id) await db.delete(expenses).where(eq(expenses.id, ed.id));
    await db
      .update(bookings)
      .set({
        shooterId: null,
        shooterPay: null,
        shooterExpenseId: null,
        editorCost: null,
        editorCostCents: null,
        editorName: null,
        editorExpenseId: null,
        editorPaidAt: null,
        editorPaidVia: null,
        editorPaidReference: null,
      })
      .where(eq(bookings.id, bookingId));
    revalidateShooterPaths();
    return {};
  }

  const rawPay = input?.pay ?? null;
  if (rawPay != null && !Number.isFinite(rawPay)) return { error: "Enter the shooter's pay as a number" };
  let pay = rawPay == null ? null : Math.round(rawPay);
  if (pay != null && pay < 0) return { error: "The shooter's pay can't be negative" };

  const shooter = await findOrCreateShooter(name, input?.phone);

  // Pay: an explicit amount (even 0) always wins. The first time a shooter is
  // put on a job with no amount given, the rate card and the job's line items
  // fill it in — the same default Lukas would have typed.
  if (pay == null && booking.shooterPay == null) {
    const items = await db
      .select({ description: bookingLineItems.description })
      .from(bookingLineItems)
      .where(eq(bookingLineItems.bookingId, bookingId));
    pay = defaultShooterPay(shooter.rates, items.map((i) => i.description));
  }

  await db.update(bookings).set({ shooterId: shooter.id, shooterPay: pay }).where(eq(bookings.id, bookingId));

  // Somewhere to put the raw files: the first time a shooter is put on a job
  // it gets its upload page link (a DB-only token, so it can't fail), and its
  // Dropbox folder is made after the response so saving never waits on
  // Dropbox. The upload page makes the folder itself if this didn't.
  if (!booking.uploadToken) {
    await ensureUploadToken(bookingId);
    try {
      after(() => prepareBookingUploadFolder(bookingId));
    } catch {
      // Outside a request (a script): just wait for it.
      await prepareBookingUploadFolder(bookingId);
    }
  }

  // Already paid: keep the expense in step with the new name/amount.
  if (booking.shooterExpenseId) {
    const [expense] = await db.select().from(expenses).where(eq(expenses.id, booking.shooterExpenseId));
    if (expense) {
      const amount = pay ?? 0;
      const description = `Shoot at ${shootAddress(booking) || "booking"}`;
      if (expense.vendor !== shooter.name || expense.amountCents !== Math.round(amount * 100) || expense.description !== description) {
        const result = await writeExpense(expense.id, expenseInput(expense, { amount, vendor: shooter.name, description }));
        if (result.error) return { error: result.error };
      }
    }
  }

  revalidateShooterPaths();
  return {};
}

/** An existing pay expense, rewritten with a new amount/vendor/description, everything else untouched. */
function expenseInput(
  row: typeof expenses.$inferSelect,
  change: { amount: number; vendor: string; description: string }
): ExpenseInput {
  return {
    date: row.date,
    amount: change.amount,
    vendor: change.vendor,
    description: change.description,
    category: row.category,
    deductiblePercent: row.deductiblePercent,
    gallons: row.gallons,
    pricePerGallon: row.pricePerGallon,
    paidPersonally: row.paidPersonally,
    spreadMonths: row.spreadMonths,
    refunded: row.refundedCents / 100,
    refundedOn: row.refundedOn,
    bookingId: row.bookingId,
    tripId: row.tripId,
    notes: row.notes,
  };
}

/**
 * The photo editor on a contracted job, the same shape as the shooter: who
 * (free text, e.g. "Pixlmob") and what it cost (whole dollars, usually
 * $15-18; null = the default, HDR_EDITOR_COST for an HDR shooter, $0
 * flambient). Undefined fields are left alone. Once paid, the logged expense
 * follows a new name or amount. Comes off the job's real revenue
 * (app/booked/bookingMath.ts).
 */
export async function setBookingEditor(
  bookingId: string,
  input: { name?: string | null; cost?: number | null }
): Promise<{ error?: string }> {
  const { cost } = input;
  if (cost != null && (!Number.isFinite(cost) || cost < 0)) return { error: "Enter the editor cost as a positive number" };
  const [row] = await db
    .select({ id: bookings.id, editorExpenseId: bookings.editorExpenseId })
    .from(bookings)
    .where(eq(bookings.id, bookingId));
  if (!row) return { error: "No booking with that id" };

  const patch: Partial<typeof bookings.$inferInsert> = {};
  if (input.name !== undefined) patch.editorName = input.name?.trim() || null;
  if (cost !== undefined) {
    // Dollars may carry cents ($4.02): editorCostCents keeps the exact amount.
    patch.editorCost = cost == null ? null : Math.round(cost);
    patch.editorCostCents = cost == null ? null : Math.round(cost * 100);
  }
  if (Object.keys(patch).length > 0) await db.update(bookings).set(patch).where(eq(bookings.id, bookingId));

  if (row.editorExpenseId) {
    const synced = await syncEditorExpense(bookingId, row.editorExpenseId);
    if (synced.error) return synced;
  }
  revalidateShooterPaths();
  return {};
}

/** Just the cost (older callers): null = back to the default. */
export async function setBookingEditorCost(bookingId: string, cost: number | null): Promise<{ error?: string }> {
  return setBookingEditor(bookingId, { cost });
}

/** The editor's cost and the expense fields for one booking: the recorded cost, else the shooter style's default. */
async function loadEditorRow(bookingId: string) {
  const booking = await loadBookingShooterRow(bookingId);
  if (!booking) return null;
  const [extra] = await db
    .select({
      editorName: bookings.editorName,
      editorCost: bookings.editorCost,
      editorCostCents: bookings.editorCostCents,
      editorExpenseId: bookings.editorExpenseId,
      editorPaidVia: bookings.editorPaidVia,
      editorPaidReference: bookings.editorPaidReference,
      style: shooters.style,
    })
    .from(bookings)
    .leftJoin(shooters, eq(shooters.id, bookings.shooterId))
    .where(eq(bookings.id, bookingId));
  const cost = editorCost(extra?.style ?? null, extra?.editorCost ?? null, extra?.editorCostCents ?? null);
  return {
    ...booking,
    editorName: extra?.editorName ?? null,
    editorExpenseId: extra?.editorExpenseId ?? null,
    editorPaidVia: extra?.editorPaidVia ?? null,
    editorPaidReference: extra?.editorPaidReference ?? null,
    cost,
    vendor: extra?.editorName?.trim() || "Photo editor",
    description: `Editing for ${shootAddress(booking) || "booking"}`,
  };
}

/** Keeps a paid editor's expense in step with the booking's editor name and cost. */
async function syncEditorExpense(bookingId: string, expenseId: string): Promise<{ error?: string }> {
  const row = await loadEditorRow(bookingId);
  const [expense] = await db.select().from(expenses).where(eq(expenses.id, expenseId));
  if (!row || !expense) return {};
  if (row.cost <= 0) {
    await db.delete(expenses).where(eq(expenses.id, expenseId));
    await db.update(bookings).set({ editorExpenseId: null }).where(eq(bookings.id, bookingId));
    return {};
  }
  if (expense.vendor === row.vendor && expense.amountCents === Math.round(row.cost * 100) && expense.description === row.description) return {};
  const result = await writeExpense(expense.id, expenseInput(expense, { amount: row.cost, vendor: row.vendor, description: row.description }));
  return result.error ? { error: result.error } : {};
}

/** How the editor was paid: logged as a Subcontractors expense, or from the prepaid Pixlmob balance (no expense). */
export type EditorPaidVia = "expense" | "balance";

export interface EditorPaidInput {
  /** Default "expense". */
  via?: EditorPaidVia;
  /** "balance" only: the exact amount charged, in cents (e.g. 402); omitted = the booking's current cost. */
  amountCents?: number;
  /** "balance" only: names the editor (e.g. "Pixlmob") when given. */
  editorName?: string | null;
  /** "balance" only: the Pixlmob order id, so a retry is recognised. */
  reference?: string | null;
}

/**
 * "Paid" for the editor. via "expense" (default), like the shooter's: logs
 * the editor's cost as a Subcontractors expense on the job (dated today).
 * via "balance" (Lukas, 2026-11-28): paid out of the prepaid Pixlmob
 * balance, whose top-ups are the real expenses, so it records the exact
 * amount (editorCostCents), the time and the order id but never an expense;
 * the cost still comes off the job's real revenue and profit like an unpaid
 * one. paid: false undoes either. Needs a cost above $0.
 */
export async function setEditorPaid(bookingId: string, paid: boolean, input: EditorPaidInput = {}): Promise<{ error?: string }> {
  const row = await loadEditorRow(bookingId);
  if (!row) return { error: "No booking with that id" };
  const via: EditorPaidVia = input.via ?? "expense";

  if (!paid) {
    if (row.editorExpenseId) await db.delete(expenses).where(eq(expenses.id, row.editorExpenseId));
    if (!row.editorExpenseId && !row.editorPaidVia) return {};
    await db
      .update(bookings)
      .set({ editorExpenseId: null, editorPaidAt: null, editorPaidVia: null, editorPaidReference: null })
      .where(eq(bookings.id, bookingId));
    revalidateShooterPaths();
    return {};
  }

  if (via === "balance") {
    if (row.editorExpenseId) return { error: "The editor is already paid with a logged expense; mark it unpaid first" };
    const { amountCents } = input;
    if (amountCents !== undefined && (!Number.isInteger(amountCents) || amountCents <= 0)) {
      return { error: "amountCents must be a positive whole number of cents" };
    }
    const cents = amountCents ?? Math.round(row.cost * 100);
    if (cents <= 0) return { error: "Set the editor's cost first" };
    const patch: Partial<typeof bookings.$inferInsert> = {
      editorCost: Math.round(cents / 100),
      editorCostCents: cents,
      editorPaidVia: "balance",
      editorPaidReference: input.reference?.trim() || null,
    };
    // A retry of the same payment keeps the first paid time.
    if (row.editorPaidVia !== "balance") patch.editorPaidAt = new Date();
    if (input.editorName !== undefined) patch.editorName = input.editorName?.trim() || null;
    await db.update(bookings).set(patch).where(eq(bookings.id, bookingId));
    revalidateShooterPaths();
    return {};
  }

  if (row.editorExpenseId) return {};
  if (row.editorPaidVia === "balance") return { error: "The editor is already paid from the Pixlmob balance; undo that first" };
  if (row.cost <= 0) return { error: "Set the editor's cost first" };

  const result = await writeExpense(null, {
    date: pacificDate(new Date()),
    amount: row.cost,
    vendor: row.vendor,
    description: row.description,
    category: "contract_labor",
    deductiblePercent: 100,
    gallons: null,
    pricePerGallon: null,
    paidPersonally: false,
    spreadMonths: 1,
    refunded: 0,
    refundedOn: null,
    bookingId,
    tripId: null,
    notes: null,
  });
  if (result.error || !result.id) return { error: result.error ?? "Couldn't log the payment" };
  await db
    .update(bookings)
    .set({ editorExpenseId: result.id, editorPaidAt: new Date(), editorPaidVia: "expense", editorPaidReference: null })
    .where(eq(bookings.id, bookingId));
  revalidateShooterPaths();
  return {};
}

/** Editors named on past bookings, most used first, for the booking form's picker. */
export async function listEditors(): Promise<string[]> {
  const rows = await db
    .select({ name: bookings.editorName, n: sql<number>`count(*)::int` })
    .from(bookings)
    .where(sql`${bookings.editorName} is not null`)
    .groupBy(bookings.editorName)
    .orderBy(sql`count(*) desc`);
  return rows.map((r) => r.name!).filter(Boolean);
}

/**
 * "Paid <name>": logs the agreed pay as a Subcontractors expense on the job
 * (one per booking, dated today) and remembers it, or removes it again when
 * un-marking. Paying needs a shooter and a positive amount first.
 */
export async function setShooterPaid(bookingId: string, paid: boolean): Promise<{ error?: string }> {
  const booking = await loadBookingShooterRow(bookingId);
  if (!booking) return { error: "No booking with that id" };

  if (!paid) {
    if (!booking.shooterExpenseId) return {};
    await db.delete(expenses).where(eq(expenses.id, booking.shooterExpenseId));
    await db.update(bookings).set({ shooterExpenseId: null }).where(eq(bookings.id, bookingId));
    revalidateShooterPaths();
    return {};
  }

  // Already paid: nothing to do (don't log the job twice).
  if (booking.shooterExpenseId) return {};

  const [shooter] = booking.shooterId
    ? await db.select({ name: shooters.name }).from(shooters).where(eq(shooters.id, booking.shooterId))
    : [];
  const pay = booking.shooterPay;
  if (!shooter || pay == null || pay <= 0) return { error: "Set the shooter's pay first" };

  const result = await writeExpense(null, {
    date: pacificDate(new Date()),
    amount: pay,
    vendor: shooter.name,
    description: `Shoot at ${shootAddress(booking) || "booking"}`,
    category: "contract_labor",
    deductiblePercent: 100,
    gallons: null,
    pricePerGallon: null,
    paidPersonally: false,
    spreadMonths: 1,
    refunded: 0,
    refundedOn: null,
    bookingId,
    tripId: null,
    notes: null,
  });
  if (result.error || !result.id) return { error: result.error ?? "Couldn't log the payment" };

  await db.update(bookings).set({ shooterExpenseId: result.id }).where(eq(bookings.id, bookingId));
  revalidateShooterPaths();
  return {};
}

/**
 * Payments of $2,000+ to one contractor in a year need a 1099-NEC starting
 * with 2026 payments ($600 before). Confirm with a tax pro.
 */
const FORM_1099_NEC_THRESHOLD = 2000;

export interface ShooterSummary {
  year: number;
  /** Shot jobs whose shooter hasn't been paid yet, oldest job first. */
  owed: {
    bookingId: string;
    address: string | null;
    city: string | null;
    jobDate: string | null;
    shooterName: string;
    pay: number;
  }[];
  owedTotal: number;
  /** Every shooter's pay logged this year, for the 1099. Shooters with none are listed with 0. */
  byShooter: { id: string; name: string; paidTotal: number; jobs: number; needs1099: boolean }[];
  form1099Threshold: number;
}

/** The Finances page's shooter section: what's owed, and who was paid what this year. */
export async function loadShooterSummary(): Promise<ShooterSummary> {
  const year = Number(pacificDate(new Date()).slice(0, 4));

  const [owedRows, byShooterRows] = await Promise.all([
    db
      .select({
        bookingId: bookings.id,
        address: sql<string | null>`coalesce(${listings.address}, ${bookings.address})`,
        city: sql<string | null>`coalesce(${listings.city}, ${bookings.city})`,
        jobDate: bookings.jobDate,
        shooterName: shooters.name,
        pay: sql<number>`coalesce(${bookings.shooterPay}, 0)::int`,
      })
      .from(bookings)
      .innerJoin(shooters, eq(shooters.id, bookings.shooterId))
      .leftJoin(listings, eq(listings.id, bookings.listingId))
      .where(
        and(
          sql`${bookings.shooterPay} > 0`,
          isNull(bookings.shooterExpenseId),
          // Shot, or further along: the work is done, so the pay is owed.
          inArray(bookings.stage, ["editing", "invoice_sent", "completed"] as BookingStage[])
        )
      )
      // Oldest job first: the one waiting longest is the one to pay.
      .orderBy(asc(bookings.jobDate)),
    db
      .select({
        id: shooters.id,
        name: shooters.name,
        // Only this year's linked pay expenses count; the join's date condition
        // leaves bookings paid in other years (or not paid at all) unmatched.
        jobs: sql<number>`count(${expenses.id})::int`,
        paidCents: sql<number>`coalesce(sum(${expenses.amountCents} - ${expenses.refundedCents}), 0)::int`,
      })
      .from(shooters)
      .leftJoin(bookings, eq(bookings.shooterId, shooters.id))
      .leftJoin(
        expenses,
        and(eq(expenses.id, bookings.shooterExpenseId), sql`extract(year from ${expenses.date}) = ${year}`)
      )
      .groupBy(shooters.id, shooters.name)
      .orderBy(asc(shooters.name)),
  ]);

  const owed = owedRows.map((r) => ({
    bookingId: r.bookingId,
    address: r.address,
    city: r.city,
    jobDate: r.jobDate ? pacificDate(r.jobDate) : null,
    shooterName: r.shooterName,
    pay: Number(r.pay),
  }));

  return {
    year,
    owed,
    owedTotal: owed.reduce((sum, r) => sum + r.pay, 0),
    byShooter: byShooterRows.map((r) => {
      const paidTotal = Number(r.paidCents) / 100;
      return {
        id: r.id,
        name: r.name,
        paidTotal,
        jobs: Number(r.jobs),
        needs1099: paidTotal >= FORM_1099_NEC_THRESHOLD,
      };
    }),
    form1099Threshold: FORM_1099_NEC_THRESHOLD,
  };
}
