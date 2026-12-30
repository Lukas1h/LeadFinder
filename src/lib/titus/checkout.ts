/**
 * Titus hosted checkout API calls. Server-only, but takes config + fetch so
 * tests never need env or network.
 */
import type { TitusCheckoutStatus } from "./types";

export interface TitusApiConfig {
  baseUrl: string;
  apiKey: string;
}

export class TitusApiError extends Error {
  status: number;

  constructor(message: string, status: number) {
    super(message);
    this.name = "TitusApiError";
    this.status = status;
  }
}

export interface TitusCheckout {
  id: string;
  orderId: string | null;
  status: TitusCheckoutStatus;
  amount: number;
  refundedAmount: number;
  paymentMethod: string | null;
  lastPaymentError?: string | null;
  checkoutUrl: string;
}

export function checkoutIdempotencyKey(bookingId: string, total: number, attempt = 1): string {
  const base = `booking-${bookingId}-${Math.round(total * 100)}`;
  return attempt > 1 ? `${base}-${attempt}` : base;
}

export function nextAttempt(storedKey: string | null, bookingId: string, total: number): number {
  if (!storedKey) return 1;
  const base = `booking-${bookingId}-${Math.round(total * 100)}`;
  if (storedKey === base) return 2;
  if (!storedKey.startsWith(`${base}-`)) return 1;
  const suffix = storedKey.slice(base.length + 1);
  if (!/^\d+$/.test(suffix)) return 1;
  const attempt = Number(suffix);
  return attempt > 0 ? attempt + 1 : 1;
}

export function toZip5(zip: string | null | undefined): string | null {
  const trimmed = zip?.trim() ?? "";
  const match = /^(\d{5})/.exec(trimmed);
  return match ? match[1] : null;
}

export function toPhoneDigits(phone: string | null | undefined): string | null {
  let digits = (phone ?? "").replace(/\D/g, "");
  if (digits.length === 11 && digits.startsWith("1")) digits = digits.slice(1);
  return digits.length === 10 ? digits : null;
}

export interface BuildCheckoutRequestInput {
  bookingId: string;
  total: number;
  description: string;
  idempotencyKey: string;
  successUrl: string;
  cancelUrl: string;
  address: {
    line1: string | null | undefined;
    city: string | null | undefined;
    state: string | null | undefined;
    zip: string | null | undefined;
  } | null;
  contact: {
    firstName: string | null | undefined;
    lastName: string | null | undefined;
    phone: string | null | undefined;
  } | null;
}

export function buildCheckoutRequest(input: BuildCheckoutRequestInput) {
  const { total } = input;
  if (!Number.isFinite(total) || total < 1 || total > 50000) {
    throw new Error("Titus checkout amount must be between $1 and $50,000");
  }

  const body: {
    orderId: string;
    idempotencyKey: string;
    amount: number;
    description: string;
    payNowEnabled: false;
    prefillData: { preferredPaymentMethod: "pay-at-close" };
    successUrl: string;
    cancelUrl: string;
    metadata: { bookingId: string };
    project?: {
      address?: { addressLine1: string; city: string; state: string; zip: string };
      contact?: { firstName?: string; lastName?: string; phone?: string };
    };
  } = {
    orderId: input.bookingId,
    idempotencyKey: input.idempotencyKey,
    amount: Math.round(total * 100) / 100,
    description: input.description,
    payNowEnabled: false,
    prefillData: { preferredPaymentMethod: "pay-at-close" },
    successUrl: input.successUrl,
    cancelUrl: input.cancelUrl,
    metadata: { bookingId: input.bookingId },
  };

  let projectedAddress:
    | { addressLine1: string; city: string; state: string; zip: string }
    | undefined;
  if (input.address) {
    const line1 = input.address.line1?.trim() ?? "";
    const city = input.address.city?.trim() ?? "";
    const state = (input.address.state ?? "").trim().toUpperCase();
    const zip = toZip5(input.address.zip);
    if (line1 && city && /^[A-Z]{2}$/.test(state) && zip) {
      projectedAddress = { addressLine1: line1, city, state, zip };
    }
  }

  let projectedContact:
    | { firstName?: string; lastName?: string; phone?: string }
    | undefined;
  if (input.contact) {
    const contact: { firstName?: string; lastName?: string; phone?: string } = {};
    const firstName = input.contact.firstName?.trim();
    const lastName = input.contact.lastName?.trim();
    const phone = toPhoneDigits(input.contact.phone);
    if (firstName) contact.firstName = firstName;
    if (lastName) contact.lastName = lastName;
    if (phone) contact.phone = phone;
    if (Object.keys(contact).length > 0) projectedContact = contact;
  }

  if (projectedAddress || projectedContact) {
    body.project = {};
    if (projectedAddress) body.project.address = projectedAddress;
    if (projectedContact) body.project.contact = projectedContact;
  }

  return body;
}

export type TitusCheckoutRequestBody = ReturnType<typeof buildCheckoutRequest>;

async function parseResponseBody(res: Response): Promise<unknown> {
  try {
    if (typeof res.text === "function") {
      const raw = await res.text();
      return raw ? JSON.parse(raw) : null;
    }
    if (typeof res.json === "function") return await res.json();
  } catch {
    return null;
  }
  return null;
}

function apiError(status: number, body: unknown, apiKey: string): TitusApiError {
  let message: string | null = null;
  if (body && typeof body === "object") {
    const record = body as Record<string, unknown>;
    if (typeof record.message === "string" && record.message) message = record.message;
    else if (typeof record.error === "string" && record.error) message = record.error;
  }
  if (!message) message = `Titus API request failed (${status})`;
  if (apiKey) message = message.split(apiKey).join("[redacted]");
  return new TitusApiError(message, status);
}

function baseUrlOf(cfg: TitusApiConfig): string {
  return cfg.baseUrl.replace(/\/+$/, "");
}

export async function createTitusCheckout(
  cfg: TitusApiConfig,
  body: TitusCheckoutRequestBody,
  fetchImpl: typeof fetch = fetch,
): Promise<{ id: string; checkoutUrl: string; status: TitusCheckoutStatus }> {
  const res = await fetchImpl(`${baseUrlOf(cfg)}/v1/checkouts`, {
    method: "POST",
    headers: { "Content-Type": "application/json", "x-api-key": cfg.apiKey },
    body: JSON.stringify(body),
  });
  const json = await parseResponseBody(res);
  if (!res.ok) throw apiError(res.status, json, cfg.apiKey);
  const data =
    json && typeof json === "object" && "data" in json
      ? (json as { data?: Record<string, unknown> }).data
      : null;
  const id = typeof data?.id === "string" ? data.id : "";
  const checkoutUrl = typeof data?.checkoutUrl === "string" ? data.checkoutUrl : "";
  if (!id || !checkoutUrl) {
    throw new TitusApiError("Titus checkout response missing id or checkoutUrl", 502);
  }
  const status =
    typeof data?.status === "string" && data.status
      ? (data.status as TitusCheckoutStatus)
      : "requires-payment";
  return { id, checkoutUrl, status };
}

export async function getTitusCheckout(
  cfg: TitusApiConfig,
  id: string,
  fetchImpl: typeof fetch = fetch,
): Promise<TitusCheckout> {
  const res = await fetchImpl(
    `${baseUrlOf(cfg)}/v1/checkouts/${encodeURIComponent(id)}`,
    {
      method: "GET",
      headers: { "x-api-key": cfg.apiKey },
    },
  );
  const json = await parseResponseBody(res);
  if (!res.ok) throw apiError(res.status, json, cfg.apiKey);
  const data =
    json && typeof json === "object" && "data" in json
      ? (json as { data?: unknown }).data
      : null;
  if (!data || typeof data !== "object") {
    throw new TitusApiError("Titus checkout response missing data", 502);
  }
  return data as TitusCheckout;
}

export async function cancelTitusCheckout(
  cfg: TitusApiConfig,
  id: string,
  fetchImpl: typeof fetch = fetch,
): Promise<boolean> {
  const res = await fetchImpl(
    `${baseUrlOf(cfg)}/v1/checkouts/${encodeURIComponent(id)}/cancel`,
    {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "x-api-key": cfg.apiKey,
        "Idempotency-Key": `cancel-${id}`,
      },
    },
  );
  const json = await parseResponseBody(res);
  if (res.ok) return true;
  // Already canceled/succeeded (or gone) isn't something the caller can fix by retrying.
  if (res.status >= 400 && res.status < 500) return false;
  throw apiError(res.status, json, cfg.apiKey);
}
