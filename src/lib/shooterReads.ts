/**
 * The read side of shooters (see ./shooters.ts), with no next/cache import, so
 * the booking loaders can use it: src/app/booked/data.ts is also imported by
 * the client-side Booked list (for groupBookings), and a module that touches
 * revalidatePath can't be in a client bundle.
 */
import { asc, inArray } from "drizzle-orm";
import { db } from "@/db";
import { expenses, shooters } from "@/db/schema";
import type { ShooterRates } from "@/db/schema";
import { editorCost } from "@/lib/markets";
import { pacificDate } from "@/lib/finance/math";

/** The shooter on one booking, as the Booked page and the app show it. */
export interface BookingShooter {
  id: string;
  name: string;
  /** Their number, for texting them the shoot's upload link; null until it's entered. */
  phone: string | null;
  /** "hdr" jobs also cost an editor (HDR_EDITOR_COST); "flambient" don't. */
  style: "hdr" | "flambient";
  /** The photo editor's cost on this job: the recorded amount, else the style's default. */
  editorCost: number;
  /** True while editorCost is the default (nothing recorded on the booking yet). */
  editorCostIsDefault: boolean;
  /** Who edited it ("Pixlmob"); null = not named. */
  editorName: string | null;
  /** When the editor was paid ("YYYY-MM-DD"): the expense's date, else editor_paid_at; null while unpaid. */
  editorPaidAt: string | null;
  editorExpenseId: string | null;
  /** "expense" (a logged Subcontractors expense), "balance" (from the prepaid Pixlmob balance, no expense), null = unpaid. */
  editorPaidVia: "expense" | "balance" | null;
  /** The Pixlmob order id a balance payment came from. */
  editorPaidReference: string | null;
  /** Whole dollars agreed for this job; null until it's set. */
  pay: number | null;
  /** The linked expense's date ("YYYY-MM-DD") when paid; null while unpaid. */
  paidAt: string | null;
  expenseId: string | null;
}

/**
 * A shooter as a picker option: their number and rate card ride along so the
 * form picking them can prefill the phone and the pay their rates give the
 * job's line items (lib/shooterPay.ts).
 */
export interface ShooterOption {
  id: string;
  name: string;
  phone: string | null;
  rates: ShooterRates;
}

/** Every shooter on file, for the picker on a booking. */
export async function listShooters(): Promise<ShooterOption[]> {
  return db
    .select({ id: shooters.id, name: shooters.name, phone: shooters.phone, rates: shooters.rates })
    .from(shooters)
    .orderBy(asc(shooters.name));
}

/**
 * The shooter for each of these bookings, batched: one shooters query and one
 * expenses query for the whole page (no per-row N+1). Every booking id gets an
 * entry — null when it has no shooter.
 */
export async function shootersByBookingId(
  rows: {
    id: string;
    shooterId: string | null;
    shooterPay: number | null;
    shooterExpenseId: string | null;
    editorCost?: number | null;
    editorCostCents?: number | null;
    editorName?: string | null;
    editorExpenseId?: string | null;
    editorPaidAt?: Date | null;
    editorPaidVia?: string | null;
    editorPaidReference?: string | null;
  }[]
): Promise<Map<string, BookingShooter | null>> {
  const shooterIds = [...new Set(rows.map((r) => r.shooterId).filter((id): id is string => id != null))];
  const expenseIds = [
    ...new Set(rows.flatMap((r) => [r.shooterExpenseId, r.editorExpenseId ?? null]).filter((id): id is string => id != null)),
  ];

  const [shooterRows, expenseRows] = await Promise.all([
    shooterIds.length > 0
      ? db
          .select({ id: shooters.id, name: shooters.name, phone: shooters.phone, style: shooters.style })
          .from(shooters)
          .where(inArray(shooters.id, shooterIds))
      : Promise.resolve([]),
    expenseIds.length > 0
      ? db
          .select({ id: expenses.id, date: expenses.date })
          .from(expenses)
          .where(inArray(expenses.id, expenseIds))
      : Promise.resolve([]),
  ]);

  const shooterById = new Map(shooterRows.map((s) => [s.id, s]));
  const expenseDateById = new Map(expenseRows.map((e) => [e.id, e.date]));

  const out = new Map<string, BookingShooter | null>();
  for (const row of rows) {
    const shooter = row.shooterId ? shooterById.get(row.shooterId) : undefined;
    out.set(
      row.id,
      shooter
        ? {
            id: shooter.id,
            name: shooter.name,
            phone: shooter.phone,
            style: shooter.style === "flambient" ? "flambient" : "hdr",
            editorCost: editorCost(shooter.style, row.editorCost, row.editorCostCents),
            editorCostIsDefault: row.editorCost == null && row.editorCostCents == null,
            editorName: row.editorName ?? null,
            editorPaidAt: row.editorExpenseId
              ? (expenseDateById.get(row.editorExpenseId) ?? null)
              : row.editorPaidVia === "balance" && row.editorPaidAt
                ? pacificDate(row.editorPaidAt)
                : null,
            editorExpenseId: row.editorExpenseId ?? null,
            editorPaidVia: row.editorExpenseId ? "expense" : row.editorPaidVia === "balance" ? "balance" : null,
            editorPaidReference: row.editorPaidVia === "balance" ? (row.editorPaidReference ?? null) : null,
            pay: row.shooterPay,
            paidAt: row.shooterExpenseId ? (expenseDateById.get(row.shooterExpenseId) ?? null) : null,
            expenseId: row.shooterExpenseId,
          }
        : null
    );
  }
  return out;
}
