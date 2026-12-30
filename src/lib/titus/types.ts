/**
 * Titus pay at close (https://docs.gotitus.com): shared types. Client-safe:
 * nothing here may import server code or hold a secret.
 */
import type { PaidVia, TitusApplicationState, TitusCheckoutStatus } from "@/db/schema";

export type { PaidVia, TitusApplicationState, TitusCheckoutStatus };

/**
 * Which Titus path the agent dashboard uses:
 * - "api": hosted checkout (amount locked, webhook marks it paid). Needs
 *   TITUS_API_KEY, TITUS_WEBHOOK_SECRET and TITUS_API_BASE_URL.
 * - "link": the business's Financing link with ?amount= (the agent can change
 *   the amount; no webhook, Lukas tracks it in the Titus dashboard).
 * - "off": Titus hidden everywhere.
 */
export type TitusMode = "api" | "link" | "off";

/** Titus connection status for Settings. Booleans and public values only, never a secret. */
export interface TitusStatus {
  mode: TitusMode;
  apiKeySet: boolean;
  webhookSecretSet: boolean;
  baseUrl: string | null;
  /** "production" for api.gotitus.com, "staging" for api.gotitus.dev, else "custom"; null when unset. */
  environment: "production" | "staging" | "custom" | null;
  /** The Financing link in use (env TITUS_PAY_LINK, else app_settings.titus_pay_link). */
  payLink: string | null;
  payLinkSource: "env" | "settings" | null;
  /** For the estimate modal: env TITUS_BUSINESS_SHORT_CODE, else the pay link's last path segment. */
  shortCode: string | null;
  /** Env var names still missing for the API path. */
  missing: string[];
}

/** What the dashboard shows instead of (or beside) the pay buttons. */
export type PaymentNotice =
  | "processing" // Titus checkout processing: payment started, pending
  | "under_review" // pay-at-close application in manual review
  | "denied" // pay-at-close application declined
  | "returned"; // came back from Titus (successUrl) and the webhook hasn't confirmed yet

/** The payment buttons for one booking's invoice on the agent dashboard. */
export interface PaymentActions {
  paid: boolean;
  paidVia: PaidVia | null;
  /** "Pay now online": the Square invoice's public page. Null = hidden. */
  payNow: { href: string } | null;
  /** Why payNow is null while unpaid (for Lukas / logs; agents see nothing). */
  payNowMissing: "hidden_by_lukas" | "no_square_link" | "zero_total" | "titus_pending" | null;
  /**
   * "Pay at close": "api" = POST /api/a/<token>/titus {bookingId} → { url },
   * then go there; "link" = open href (Financing link with ?amount=). Null = hidden.
   */
  payAtClose: { kind: "api" } | { kind: "link"; href: string } | null;
  /** "View invoice". */
  viewInvoice: string | null;
  notice: PaymentNotice | null;
  /** For the "$0 due" estimate prompt beside the total; null = no prompt. */
  estimate: { shortCode: string; amount: number } | null;
}
