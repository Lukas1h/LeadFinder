/**
 * Titus pay at close: connection status from env + settings (no secrets exposed).
 * Pure: safe to import from server components and tests.
 */
import type { TitusMode, TitusStatus } from "./types";

export const TITUS_WEBHOOK_PATH = "/api/webhooks/titus";
export const TITUS_WEBHOOK_URL = "https://realestate.lukashahn.art/api/webhooks/titus";

const TITUS_PAY_LINK_RE = /^https:\/\/www\.gotitus\.(com|dev)\/pay\/[A-Za-z0-9_-]+$/;

/** Accept only a canonical Financing link (no query/hash/trailing slash). */
export function normalizePayLink(input: string | null | undefined): string | null {
  if (!input) return null;
  let link = input.trim();
  const cut = link.search(/[?#]/);
  if (cut >= 0) link = link.slice(0, cut);
  link = link.replace(/\/+$/, "");
  return TITUS_PAY_LINK_RE.test(link) ? link : null;
}

function normalizeBaseUrl(raw: string | undefined): string | null {
  const trimmed = raw?.trim();
  if (!trimmed) return null;
  const base = trimmed.replace(/\/+$/, "");
  return base.startsWith("https://") && base.length > "https://".length ? base : null;
}

export function titusStatusFrom(
  env: Record<string, string | undefined>,
  settingsPayLink: string | null,
): TitusStatus {
  const apiKeySet = !!env.TITUS_API_KEY?.trim();
  const webhookSecretSet = !!env.TITUS_WEBHOOK_SECRET?.trim();
  const baseUrl = normalizeBaseUrl(env.TITUS_API_BASE_URL);

  const environment: TitusStatus["environment"] =
    baseUrl === "https://api.gotitus.com"
      ? "production"
      : baseUrl === "https://api.gotitus.dev"
        ? "staging"
        : baseUrl
          ? "custom"
          : null;

  const envLink = normalizePayLink(env.TITUS_PAY_LINK);
  const settingsLink = normalizePayLink(settingsPayLink);
  const payLink = envLink ?? settingsLink;
  const payLinkSource: TitusStatus["payLinkSource"] = envLink
    ? "env"
    : settingsLink
      ? "settings"
      : null;

  const envShortCode = env.TITUS_BUSINESS_SHORT_CODE?.trim();
  const linkShortCode = payLink ? (payLink.split("/").pop() ?? null) : null;
  const shortCode = envShortCode || linkShortCode || null;

  const missing: string[] = [];
  if (!apiKeySet) missing.push("TITUS_API_KEY");
  if (!webhookSecretSet) missing.push("TITUS_WEBHOOK_SECRET");
  if (!baseUrl) missing.push("TITUS_API_BASE_URL");

  const mode: TitusMode = missing.length === 0 ? "api" : payLink ? "link" : "off";

  return {
    mode,
    apiKeySet,
    webhookSecretSet,
    baseUrl,
    environment,
    payLink,
    payLinkSource,
    shortCode,
    missing,
  };
}

/** Titus Financing link with the invoice amount pre-filled ($1500 and $1499.50, not $1500.00). */
export function payLinkUrl(payLink: string, amountDollars: number): string {
  const amount = Number.isInteger(amountDollars)
    ? String(amountDollars)
    : amountDollars.toFixed(2);
  return `${payLink}?amount=${amount}`;
}
