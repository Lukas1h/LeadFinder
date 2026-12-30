/**
 * Titus webhook verification + event handling (pure: the store is injected).
 * Shared by the webhook route and the successUrl checkout refresh.
 */
import { createHmac, timingSafeEqual } from "node:crypto";
import type {
  PaidVia,
  TitusApplicationState,
  TitusCheckoutStatus,
} from "./types";

export type VerifySignatureResult =
  | { ok: true }
  | { ok: false; reason: "missing" | "bad_timestamp" | "stale" | "bad_signature" };

export function verifyTitusSignature(input: {
  secret: string;
  rawBody: string;
  signature: string | null | undefined;
  timestamp: string | null | undefined;
  now?: number;
}): VerifySignatureResult {
  const { secret, rawBody, now = Date.now() } = input;
  const signature = input.signature?.trim();
  const timestamp = input.timestamp?.trim();
  if (!secret || !signature || !timestamp) return { ok: false, reason: "missing" };

  const ts = Number(timestamp);
  if (!Number.isFinite(ts)) return { ok: false, reason: "bad_timestamp" };
  if (Math.abs(now - ts) > 5 * 60 * 1000) return { ok: false, reason: "stale" };

  const hmac = (data: string) => createHmac("sha256", secret).update(data).digest("hex");
  const candidates = [hmac(`${timestamp}.${rawBody}`)];
  try {
    const reserialized = JSON.stringify(JSON.parse(rawBody));
    if (typeof reserialized === "string") {
      candidates.push(hmac(`${timestamp}.${reserialized}`));
    }
  } catch {
    // Not JSON: the raw-body signature is the only candidate.
  }

  const provided = signature.toLowerCase();
  for (const expected of candidates) {
    const a = Buffer.from(provided, "utf8");
    const b = Buffer.from(expected, "utf8");
    if (a.length === b.length && timingSafeEqual(a, b)) return { ok: true };
  }
  return { ok: false, reason: "bad_signature" };
}

export interface TitusEvent {
  id: string;
  type: string;
  createdAt: string | null;
  payload: Record<string, unknown>;
}

export function parseTitusEvent(rawBody: string): TitusEvent | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawBody);
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
  const obj = parsed as Record<string, unknown>;
  if (typeof obj.id !== "string" || !obj.id) return null;
  if (typeof obj.type !== "string" || !obj.type) return null;
  const payload =
    obj.payload && typeof obj.payload === "object" && !Array.isArray(obj.payload)
      ? (obj.payload as Record<string, unknown>)
      : {};
  return {
    id: obj.id,
    type: obj.type,
    createdAt: typeof obj.createdAt === "string" ? obj.createdAt : null,
    payload,
  };
}

export interface TitusBookingRef {
  id: string;
  paidAt: Date | null;
  paidVia: PaidVia | null;
  address: string;
  titusCheckoutId: string | null;
  titusStatus: TitusCheckoutStatus | null;
  titusRefundedAmount: number | null;
}

export interface TitusStore {
  hasEvent(eventId: string): Promise<boolean>;
  recordEvent(event: TitusEvent, bookingId: string | null): Promise<void>;
  findBookingById(id: string): Promise<TitusBookingRef | null>;
  findBookingByCheckoutId(checkoutId: string): Promise<TitusBookingRef | null>;
  updateTitus(
    bookingId: string,
    patch: {
      titusCheckoutId?: string;
      titusStatus?: TitusCheckoutStatus;
      titusApplication?: TitusApplicationState;
      titusRefundedAmount?: number;
    },
  ): Promise<void>;
  /** Sets paidAt/paidVia "titus" only if unpaid, then advances to completed. */
  markPaidViaTitus(bookingId: string): Promise<"paid" | "already_paid">;
  notify(
    kind: "paid" | "double_payment" | "under_review" | "approved" | "denied" | "refund" | "canceled",
    booking: TitusBookingRef,
    detail: { amount?: number; refundedAmount?: number },
  ): Promise<void>;
}

export interface TitusCheckoutStateInput {
  id: string;
  orderId?: string | null;
  status: string;
  amount?: number;
  refundedAmount?: number;
}

export async function applyCheckoutState(
  checkout: TitusCheckoutStateInput,
  booking: TitusBookingRef,
  store: TitusStore,
): Promise<string> {
  // A different checkout id only matters if it actually paid; otherwise it's old.
  if (
    booking.titusCheckoutId &&
    booking.titusCheckoutId !== checkout.id &&
    checkout.status !== "succeeded"
  ) {
    return "stale";
  }

  const amountDetail = typeof checkout.amount === "number" ? { amount: checkout.amount } : {};
  let action = "noop";

  if (checkout.status === "succeeded") {
    await store.updateTitus(booking.id, {
      titusCheckoutId: checkout.id,
      titusStatus: "succeeded",
    });
    if (booking.paidAt == null) {
      const result = await store.markPaidViaTitus(booking.id);
      if (result === "paid") {
        await store.notify("paid", booking, amountDetail);
        action = "paid";
      } else {
        const fresh = (await store.findBookingById(booking.id)) ?? booking;
        if (fresh.paidVia !== "titus") {
          await store.notify("double_payment", fresh, amountDetail);
          action = "double_payment";
        }
      }
    } else if (booking.paidVia !== "titus") {
      await store.notify("double_payment", booking, amountDetail);
      action = "double_payment";
    }
  } else if (
    checkout.status === "processing" ||
    checkout.status === "requires-payment" ||
    checkout.status === "canceled"
  ) {
    if (booking.titusStatus !== "succeeded") {
      const previousStatus = booking.titusStatus;
      await store.updateTitus(booking.id, { titusStatus: checkout.status });
      action = `status:${checkout.status}`;
      if (
        checkout.status === "canceled" &&
        booking.paidAt == null &&
        previousStatus !== "canceled"
      ) {
        await store.notify("canceled", booking, {});
      }
    }
  }

  const refunded = checkout.refundedAmount;
  if (typeof refunded === "number" && Number.isFinite(refunded) && refunded > (booking.titusRefundedAmount ?? 0)) {
    await store.updateTitus(booking.id, { titusRefundedAmount: refunded });
    await store.notify("refund", booking, { ...amountDetail, refundedAmount: refunded });
    if (action === "noop") action = "refund";
  }

  return action;
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const APPLICATION_BY_EVENT: Record<string, TitusApplicationState> = {
  "checkout.loan_application_under_review": "under_review",
  "checkout.loan_application_approved": "approved",
  "checkout.loan_application_denied": "denied",
};

function asString(value: unknown): string | null {
  return typeof value === "string" && value ? value : null;
}

function asNumber(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

export async function applyTitusEvent(
  event: TitusEvent,
  store: TitusStore,
): Promise<{ action: string; bookingId: string | null }> {
  if (await store.hasEvent(event.id)) return { action: "duplicate", bookingId: null };

  const payload = event.payload ?? {};
  let booking: TitusBookingRef | null = null;

  const finish = async (action: string) => {
    await store.recordEvent(event, booking?.id ?? null);
    return { action, bookingId: booking?.id ?? null };
  };

  if (
    event.type === "checkout.updated" ||
    event.type === "checkout.created" ||
    event.type === "checkout.payment_failed"
  ) {
    const orderId = asString(payload.orderId);
    const checkoutId = asString(payload.id);
    if (orderId && UUID_RE.test(orderId)) {
      booking = await store.findBookingById(orderId);
    }
    if (!booking && checkoutId) {
      booking = await store.findBookingByCheckoutId(checkoutId);
    }
    if (!booking || !checkoutId) return finish("noop");
    const action = await applyCheckoutState(
      {
        id: checkoutId,
        orderId,
        status: asString(payload.status) ?? "",
        amount: asNumber(payload.amount),
        refundedAmount: asNumber(payload.refundedAmount),
      },
      booking,
      store,
    );
    return finish(action);
  }

  const application = APPLICATION_BY_EVENT[event.type];
  if (application) {
    const checkoutId = asString(payload.checkoutId) ?? asString(payload.id);
    if (checkoutId) booking = await store.findBookingByCheckoutId(checkoutId);
    if (!booking) return finish("noop");
    // A paid booking stays paid; an application state can't change that.
    if (booking.paidAt != null) return finish("noop");
    await store.updateTitus(booking.id, { titusApplication: application });
    await store.notify(application, booking, {});
    return finish(application);
  }

  if (event.type === "refund.created" || event.type === "refund.updated") {
    const checkoutId = asString(payload.checkoutId);
    if (checkoutId) booking = await store.findBookingByCheckoutId(checkoutId);
    return finish("recorded");
  }

  return finish("recorded");
}
