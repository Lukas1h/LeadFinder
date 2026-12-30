/**
 * Drizzle-backed TitusStore (lib/titus/webhook.ts) plus the connection status
 * read used across the app. The only file in lib/titus that touches the DB.
 */
import { and, eq, isNull } from "drizzle-orm";
import { db } from "@/db";
import { appSettings, bookings, listings, titusEvents } from "@/db/schema";
import { advanceBookingTo } from "@/lib/bookingStage";
import { notifyTitus } from "@/lib/push";
import { cancelSquareInvoice } from "@/lib/squareInvoice";
import { titusStatusFrom } from "./config";
import type { TitusStatus } from "./types";
import type { TitusBookingRef, TitusEvent, TitusStore } from "./webhook";

const bookingRefSelect = {
  id: bookings.id,
  paidAt: bookings.paidAt,
  paidVia: bookings.paidVia,
  address: bookings.address,
  listingAddress: listings.address,
  titusCheckoutId: bookings.titusCheckoutId,
  titusStatus: bookings.titusStatus,
  titusRefundedAmount: bookings.titusRefundedAmount,
};

type BookingRefRow = {
  id: string;
  paidAt: Date | null;
  paidVia: TitusBookingRef["paidVia"];
  address: string | null;
  listingAddress: string | null;
  titusCheckoutId: string | null;
  titusStatus: TitusBookingRef["titusStatus"];
  titusRefundedAmount: number | null;
};

function toBookingRef(row: BookingRefRow): TitusBookingRef {
  return {
    id: row.id,
    paidAt: row.paidAt,
    paidVia: row.paidVia,
    address: row.listingAddress ?? row.address ?? "",
    titusCheckoutId: row.titusCheckoutId,
    titusStatus: row.titusStatus,
    titusRefundedAmount: row.titusRefundedAmount,
  };
}

function asString(value: unknown): string | null {
  return typeof value === "string" && value ? value : null;
}

function parseDate(value: string | null): Date | null {
  if (!value) return null;
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? null : date;
}

function dollars(value: number | undefined): string {
  return `$${(value ?? 0).toLocaleString("en-US")}`;
}

export function drizzleTitusStore(): TitusStore {
  return {
    async hasEvent(eventId: string): Promise<boolean> {
      const [row] = await db
        .select({ id: titusEvents.id })
        .from(titusEvents)
        .where(eq(titusEvents.id, eventId))
        .limit(1);
      return Boolean(row);
    },

    async recordEvent(event: TitusEvent, bookingId: string | null): Promise<void> {
      const payload = event.payload ?? {};
      const checkoutId =
        asString(payload.checkoutId) ?? (event.type.startsWith("checkout.") ? asString(payload.id) : null);
      await db
        .insert(titusEvents)
        .values({
          id: event.id,
          type: event.type,
          checkoutId,
          orderId: asString(payload.orderId),
          bookingId,
          status: asString(payload.status),
          payload,
          eventCreatedAt: parseDate(event.createdAt),
        })
        .onConflictDoNothing();
    },

    async findBookingById(id: string): Promise<TitusBookingRef | null> {
      const [row] = await db
        .select(bookingRefSelect)
        .from(bookings)
        .leftJoin(listings, eq(listings.id, bookings.listingId))
        .where(eq(bookings.id, id))
        .limit(1);
      return row ? toBookingRef(row) : null;
    },

    async findBookingByCheckoutId(checkoutId: string): Promise<TitusBookingRef | null> {
      const [row] = await db
        .select(bookingRefSelect)
        .from(bookings)
        .leftJoin(listings, eq(listings.id, bookings.listingId))
        .where(eq(bookings.titusCheckoutId, checkoutId))
        .limit(1);
      return row ? toBookingRef(row) : null;
    },

    async updateTitus(bookingId, patch): Promise<void> {
      await db
        .update(bookings)
        .set({ ...patch, titusUpdatedAt: new Date() })
        .where(eq(bookings.id, bookingId));
    },

    async markPaidViaTitus(bookingId: string): Promise<"paid" | "already_paid"> {
      const [updated] = await db
        .update(bookings)
        .set({ paidAt: new Date(), paidVia: "titus" })
        .where(and(eq(bookings.id, bookingId), isNull(bookings.paidAt)))
        .returning({ id: bookings.id });
      if (!updated) return "already_paid";
      await advanceBookingTo(bookingId, "completed");
      // The Square copy would still take a card payment for the same invoice.
      await cancelSquareInvoice(bookingId).catch((err) => {
        console.error("titus: could not cancel the Square invoice", err);
      });
      return "paid";
    },

    async notify(kind, booking, detail): Promise<void> {
      let title: string;
      switch (kind) {
        case "paid":
          title = `Paid at close (Titus): ${dollars(detail.amount)}`;
          break;
        case "double_payment":
          title = "Titus paid a booking that was already paid — refund one";
          break;
        case "under_review":
          title = "Titus: pay-at-close application in review";
          break;
        case "approved":
          title = "Titus: pay-at-close application approved";
          break;
        case "denied":
          title = "Titus: pay-at-close application declined";
          break;
        case "refund":
          title = `Titus refund: ${dollars(detail.refundedAmount)}`;
          break;
        case "canceled":
          title = "Titus checkout expired/canceled";
          break;
      }
      await notifyTitus(title, booking.address);
    },
  };
}

/** Env + app_settings.titus_pay_link, the same status the Settings card reads. */
export async function loadTitusStatus(): Promise<TitusStatus> {
  const [row] = await db.select({ titusPayLink: appSettings.titusPayLink }).from(appSettings).limit(1);
  return titusStatusFrom(process.env, row?.titusPayLink ?? null);
}
