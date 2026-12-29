import { normalizePhone } from "@/lib/normalize";

/**
 * Policy constants and pure helpers for agent text sign-in (src/lib/agentLogin.ts).
 * Kept separate from the DB layer so the limits and checks can be unit-tested
 * without a database.
 */

export const LOGIN_CODE_TTL_MS = 10 * 60_000;
export const MAX_SENDS_PER_PHONE_WINDOW = 3;
export const PHONE_WINDOW_MS = 15 * 60_000;
export const MAX_SENDS_PER_PHONE_DAY = 8;
export const MAX_SENDS_PER_IP_HOUR = 10;
export const MAX_CHECKS_PER_CODE = 5;

const DAY_MS = 24 * 60 * 60 * 1000;
const IP_WINDOW_MS = 60 * 60 * 1000;

/**
 * A typed phone number normalizes to E.164 (+1XXXXXXXXXX) for the login-code
 * table and Twilio. agents.phone stores normalizePhone's dashed format, so
 * lookups convert back with normalizePhone(phone).
 */
export function phoneForLogin(raw: string): string | null {
  const normalized = normalizePhone(raw);
  if (!/^\d{3}-\d{3}-\d{4}$/.test(normalized)) return null;
  return `+1${normalized.replace(/\D/g, "")}`;
}

export interface LoginSendRow {
  phone: string;
  ip: string | null;
  createdAt: Date;
}

function withinWindow(createdAt: Date, now: Date, windowMs: number): boolean {
  const age = now.getTime() - createdAt.getTime();
  return age >= 0 && age < windowMs;
}

/**
 * Why another code request should be refused right now, based on the rows the
 * caller loaded for the last 24 h of this phone or IP. Phone limits win over IP.
 */
export function sendBlockReason(
  recent: LoginSendRow[],
  phone: string,
  ip: string | null,
  now: Date,
): "phone" | "ip" | null {
  const phoneRows = recent.filter((row) => row.phone === phone);
  const inWindow = phoneRows.filter((row) => withinWindow(row.createdAt, now, PHONE_WINDOW_MS)).length;
  if (inWindow >= MAX_SENDS_PER_PHONE_WINDOW) return "phone";

  const inDay = phoneRows.filter((row) => withinWindow(row.createdAt, now, DAY_MS)).length;
  if (inDay >= MAX_SENDS_PER_PHONE_DAY) return "phone";

  if (ip) {
    const ipRows = recent.filter(
      (row) => row.ip === ip && withinWindow(row.createdAt, now, IP_WINDOW_MS),
    ).length;
    if (ipRows >= MAX_SENDS_PER_IP_HOUR) return "ip";
  }

  return null;
}

export function codeUsable(
  row: { expiresAt: Date; consumedAt: Date | null; attempts: number },
  now: Date,
): boolean {
  return (
    row.consumedAt == null &&
    row.attempts < MAX_CHECKS_PER_CODE &&
    row.expiresAt.getTime() > now.getTime()
  );
}
