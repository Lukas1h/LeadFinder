/**
 * Titus pay at close: where it's offered and what the invoice buttons show.
 * Pure: no DB or network imports.
 */
import { payLinkUrl } from "./config";
import type {
  PaidVia,
  PaymentActions,
  TitusApplicationState,
  TitusCheckoutStatus,
  TitusMode,
  TitusStatus,
} from "./types";

/** States where Titus doesn't write pay-at-close agents (regional availability). */
export const TITUS_UNSUPPORTED_AGENT_STATES = ["ND", "RI", "SD", "VT"];

/** Lukas's policy (2026-12-30): no pay at close in California markets for now. */
export const TITUS_HIDDEN_STATES = ["CA"];

const norm = (state: string | null | undefined): string => (state ?? "").trim().toUpperCase();

export function titusStateAllowed(state: string | null | undefined): boolean {
  const s = norm(state);
  if (!s) return false;
  if (TITUS_UNSUPPORTED_AGENT_STATES.includes(s)) return false;
  if (TITUS_HIDDEN_STATES.includes(s)) return false;
  return true;
}

export function titusMarketAllowed(
  market: { state: string; states?: string[] | null } | null | undefined,
): boolean {
  if (!market) return false;
  if (!titusStateAllowed(market.state)) return false;
  // `states` are extra states some towns in the market sit in (Portland -> WA);
  // unsupported ones don't hide the whole market, but hidden ones do.
  for (const extra of market.states ?? []) {
    if (TITUS_HIDDEN_STATES.includes(norm(extra))) return false;
  }
  return true;
}

export interface PaymentActionsInput {
  paid: boolean;
  paidVia: PaidVia | null;
  total: number;
  /** An invoice exists (invoice number assigned, or the job is at invoice_sent). */
  invoiced: boolean;
  hidePayOnline: boolean;
  squarePayUrl: string | null;
  invoiceUrl: string | null;
  titus: {
    status: TitusStatus;
    stateAllowed: boolean;
    checkoutStatus: TitusCheckoutStatus | null;
    application: TitusApplicationState | null;
    returned: boolean;
  };
}

export function paymentActions(input: PaymentActionsInput): PaymentActions {
  const { paid, paidVia, total, invoiced, hidePayOnline, squarePayUrl, invoiceUrl, titus } = input;
  const checkoutStatus = titus.checkoutStatus;

  // A succeeded checkout is paid even before the webhook has written paidAt.
  if (paid || checkoutStatus === "succeeded") {
    return {
      paid: true,
      paidVia: paidVia ?? (checkoutStatus === "succeeded" ? "titus" : null),
      payNow: null,
      payNowMissing: null,
      payAtClose: null,
      viewInvoice: invoiceUrl,
      notice: null,
      estimate: null,
    };
  }

  if (checkoutStatus === "processing") {
    return {
      paid: false,
      paidVia,
      payNow: null,
      payNowMissing: "titus_pending",
      payAtClose: null,
      viewInvoice: invoiceUrl,
      notice: "processing",
      estimate: null,
    };
  }

  let payNow: PaymentActions["payNow"] = null;
  let payNowMissing: PaymentActions["payNowMissing"] = null;
  if (hidePayOnline) payNowMissing = "hidden_by_lukas";
  else if (total <= 0) payNowMissing = "zero_total";
  else if (!squarePayUrl) payNowMissing = "no_square_link";
  else payNow = { href: squarePayUrl };

  const mode: TitusMode = titus.status.mode;
  const application = titus.application;
  const payAtCloseBlocked =
    hidePayOnline ||
    // Like Square's link, only once Lukas has invoiced: the amount is final then.
    !invoiced ||
    mode === "off" ||
    !titus.stateAllowed ||
    total < 1 ||
    total > 50000 ||
    application === "under_review" ||
    application === "denied";

  let payAtClose: PaymentActions["payAtClose"] = null;
  if (!payAtCloseBlocked) {
    if (mode === "api") payAtClose = { kind: "api" };
    else if (mode === "link" && titus.status.payLink) {
      payAtClose = { kind: "link", href: payLinkUrl(titus.status.payLink, total) };
    }
  }

  const notice: PaymentActions["notice"] =
    application === "under_review"
      ? "under_review"
      : application === "denied"
        ? "denied"
        : titus.returned
          ? "returned"
          : null;

  const shortCode = titus.status.shortCode;
  const estimate = payAtClose && shortCode ? { shortCode, amount: total } : null;

  return {
    paid: false,
    paidVia,
    payNow,
    payNowMissing,
    payAtClose,
    viewInvoice: invoiceUrl,
    notice,
    estimate,
  };
}
