/**
 * Server-side Titus pay-at-close flows: starting a hosted checkout from the
 * agent dashboard and refreshing it when the agent lands back from Titus.
 * Never trusts a redirect for payment — the successUrl call does a verified
 * API read and the webhook is the source of truth.
 */
import { and, eq } from "drizzle-orm";
import { db } from "@/db";
import { agentDashboards, agents, bookingLineItems, bookings, listings } from "@/db/schema";
import { agentMarkets } from "@/lib/agentMarket";
import { getMarkets } from "@/lib/marketsData";
import { GALLERY_ORIGIN } from "@/lib/siteUrls";
import {
  buildCheckoutRequest,
  cancelTitusCheckout,
  checkoutIdempotencyKey,
  createTitusCheckout,
  getTitusCheckout,
  nextAttempt,
  TitusApiError,
} from "./checkout";
import { paymentActions, titusMarketAllowed, titusStateAllowed } from "./eligibility";
import { drizzleTitusStore, loadTitusStatus } from "./store";
import { applyCheckoutState } from "./webhook";

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const UNAVAILABLE = "Pay at close isn't available right now. Please try again or pay online.";

/**
 * Whether Titus pay at close is allowed where the booking is: its listing or
 * booking state, or — when both are blank — the agent's market. Unknown = no.
 */
export async function titusStateAllowedFor(input: {
  listingState: string | null;
  bookingState: string | null;
  agentId: string | null;
}): Promise<boolean> {
  const state = input.listingState?.trim() || input.bookingState?.trim() || null;
  if (state) return titusStateAllowed(state);
  if (!input.agentId) return false;
  const byAgent = await agentMarkets([input.agentId]);
  const mk = await getMarkets();
  const market = mk.get(byAgent.get(input.agentId));
  return titusMarketAllowed(market ? { state: market.state, states: market.states } : null);
}

/**
 * Creates (or reuses) the booking's Titus hosted checkout for the dashboard's
 * "Pay at close" button. Re-checks ownership and the same paymentActions the
 * page renders, so a stale dashboard tab can't start a checkout for a paid,
 * hidden or ineligible booking.
 */
export async function startTitusCheckout(
  token: string,
  bookingId: string,
): Promise<{ url: string } | { error: string; status: number }> {
  if (!token || !UUID_RE.test(bookingId)) return { error: "Not found", status: 404 };
  const [dashboard] = await db
    .select({ agentId: agentDashboards.agentId })
    .from(agentDashboards)
    .where(eq(agentDashboards.token, token))
    .limit(1);
  if (!dashboard) return { error: "Not found", status: 404 };

  const [row] = await db
    .select({
      id: bookings.id,
      address: bookings.address,
      city: bookings.city,
      state: bookings.state,
      listingAddress: listings.address,
      listingCity: listings.city,
      listingState: listings.state,
      listingZip: listings.zipcode,
      paidAt: bookings.paidAt,
      paidVia: bookings.paidVia,
      stage: bookings.stage,
      invoiceNumber: bookings.invoiceNumber,
      hidePayOnline: bookings.hidePayOnline,
      squareInvoiceUrl: bookings.squareInvoiceUrl,
      titusCheckoutId: bookings.titusCheckoutId,
      titusCheckoutUrl: bookings.titusCheckoutUrl,
      titusIdempotencyKey: bookings.titusIdempotencyKey,
      titusStatus: bookings.titusStatus,
      titusApplication: bookings.titusApplication,
      agentName: agents.name,
      agentPhone: agents.phone,
    })
    .from(bookings)
    .leftJoin(listings, eq(listings.id, bookings.listingId))
    .leftJoin(agents, eq(agents.id, dashboard.agentId))
    .where(and(eq(bookings.id, bookingId), eq(bookings.contactAgentId, dashboard.agentId)))
    .limit(1);
  if (!row) return { error: "Not found", status: 404 };

  const lineItems = await db
    .select({ amount: bookingLineItems.amount })
    .from(bookingLineItems)
    .where(eq(bookingLineItems.bookingId, bookingId));
  const total = lineItems.reduce((sum, item) => sum + item.amount, 0);
  const status = await loadTitusStatus();
  const stateAllowed = await titusStateAllowedFor({
    listingState: row.listingState,
    bookingState: row.state,
    agentId: dashboard.agentId,
  });
  const actions = paymentActions({
    paid: row.paidAt != null,
    paidVia: row.paidVia,
    total,
    invoiced: row.invoiceNumber != null || row.stage === "invoice_sent",
    hidePayOnline: row.hidePayOnline,
    squarePayUrl: row.squareInvoiceUrl,
    invoiceUrl: `/api/bookings/${row.id}/invoice?from=gallery`,
    titus: {
      status,
      stateAllowed,
      checkoutStatus: row.titusStatus,
      application: row.titusApplication,
      returned: false,
    },
  });
  if (actions.payAtClose?.kind !== "api") {
    return { error: "Pay at close isn't available for this booking.", status: 409 };
  }

  const keyBase = checkoutIdempotencyKey(bookingId, total);
  const keyMatchesTotal =
    row.titusIdempotencyKey === keyBase || Boolean(row.titusIdempotencyKey?.startsWith(`${keyBase}-`));
  if (
    row.titusCheckoutId &&
    row.titusStatus === "requires-payment" &&
    keyMatchesTotal &&
    row.titusCheckoutUrl
  ) {
    return { url: row.titusCheckoutUrl };
  }

  let attempt = row.titusStatus === "canceled" ? nextAttempt(row.titusIdempotencyKey, bookingId, total) : 1;
  const addressLine = row.listingAddress ?? row.address ?? "";
  const city = row.listingCity ?? row.city ?? "";
  const state = row.listingState ?? row.state ?? "";
  const zip = row.listingZip ?? null;
  const agentName = row.agentName?.trim() ?? "";
  const nameParts = agentName ? agentName.split(/\s+/) : [];
  const firstName = nameParts[0] ?? null;
  const lastName = nameParts.slice(1).join(" ") || null;
  const phone = row.agentPhone?.trim() || null;

  const request = (idempotencyKey: string) => buildCheckoutRequest({
    bookingId,
    total,
    description: `Hahn Media: listing media for ${addressLine || "listing"}`,
    idempotencyKey,
    successUrl: `${GALLERY_ORIGIN}/a/${token}/${bookingId}?titus=done`,
    cancelUrl: `${GALLERY_ORIGIN}/a/${token}/${bookingId}?titus=back`,
    address:
      addressLine || city || state || zip
        ? { line1: addressLine || null, city: city || null, state: state || null, zip: zip || null }
        : null,
    contact: firstName || lastName || phone ? { firstName, lastName, phone } : null,
  });

  try {
    const baseUrl = status.baseUrl;
    const apiKey = process.env.TITUS_API_KEY?.trim();
    if (!baseUrl || !apiKey) {
      return { error: UNAVAILABLE, status: 502 };
    }
    const cfg = { baseUrl, apiKey };
    // The total changed since the open checkout was made: close the old one so
    // nobody pays a stale amount from an old tab.
    if (row.titusCheckoutId && !keyMatchesTotal && row.titusStatus === "requires-payment") {
      await cancelTitusCheckout(cfg, row.titusCheckoutId).catch((err) => {
        console.error("titus: cancel stale checkout failed", err instanceof Error ? err.message : err);
      });
    }
    let idempotencyKey = checkoutIdempotencyKey(bookingId, total, attempt);
    let checkout = await createTitusCheckout(cfg, request(idempotencyKey));
    // An old key can replay a checkout Titus has since canceled (7-day expiry): make a fresh one.
    if (checkout.status === "canceled") {
      attempt = nextAttempt(idempotencyKey, bookingId, total);
      idempotencyKey = checkoutIdempotencyKey(bookingId, total, attempt);
      checkout = await createTitusCheckout(cfg, request(idempotencyKey));
    }
    await db
      .update(bookings)
      .set({
        titusCheckoutId: checkout.id,
        titusCheckoutUrl: checkout.checkoutUrl,
        titusIdempotencyKey: idempotencyKey,
        titusStatus: checkout.status ?? "requires-payment",
        titusUpdatedAt: new Date(),
      })
      .where(eq(bookings.id, bookingId));
    return { url: checkout.checkoutUrl };
  } catch (err) {
    if (err instanceof TitusApiError) {
      console.error(`titus: create checkout failed (${err.status}): ${err.message}`);
      return { error: UNAVAILABLE, status: 502 };
    }
    throw err;
  }
}

/** Verified API read after the agent lands on ?titus=done; errors are swallowed and logged. */
export async function refreshTitusCheckout(bookingId: string): Promise<void> {
  if (!UUID_RE.test(bookingId)) return;
  try {
    const status = await loadTitusStatus();
    if (status.mode !== "api" || !status.baseUrl) return;
    const apiKey = process.env.TITUS_API_KEY?.trim();
    if (!apiKey) return;
    const store = drizzleTitusStore();
    const booking = await store.findBookingById(bookingId);
    if (!booking?.titusCheckoutId) return;
    const checkout = await getTitusCheckout({ baseUrl: status.baseUrl, apiKey }, booking.titusCheckoutId);
    await applyCheckoutState(checkout, booking, store);
  } catch (err) {
    console.error("titus: refresh checkout failed", err instanceof Error ? err.message : err);
  }
}

/**
 * A booking just got paid some other way (Square, "Mark paid"): cancel its
 * open Titus checkout so the agent can't also pay at close. Best effort.
 */
export async function cancelOpenTitusCheckout(bookingId: string): Promise<void> {
  try {
    const status = await loadTitusStatus();
    const apiKey = process.env.TITUS_API_KEY?.trim();
    if (status.mode !== "api" || !status.baseUrl || !apiKey) return;
    const [row] = await db
      .select({ checkoutId: bookings.titusCheckoutId, status: bookings.titusStatus })
      .from(bookings)
      .where(eq(bookings.id, bookingId))
      .limit(1);
    if (!row?.checkoutId || row.status !== "requires-payment") return;
    if (await cancelTitusCheckout({ baseUrl: status.baseUrl, apiKey }, row.checkoutId)) {
      await db.update(bookings).set({ titusStatus: "canceled", titusUpdatedAt: new Date() }).where(eq(bookings.id, bookingId));
    }
  } catch (err) {
    console.error("titus: cancel open checkout failed", err instanceof Error ? err.message : err);
  }
}
