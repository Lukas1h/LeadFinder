import { and, desc, eq, gte, lt, or, sql } from "drizzle-orm";
import { db } from "@/db";
import { agentLoginCodes, agents } from "@/db/schema";
import { normalizePhone } from "@/lib/normalize";
import {
  codeUsable,
  LOGIN_CODE_TTL_MS,
  MAX_CHECKS_PER_CODE,
  phoneForLogin,
  sendBlockReason,
} from "@/lib/agentLoginPolicy";
import { checkVerificationCode, sendVerificationCode, twilioVerifyConfigured } from "@/lib/twilioVerify";

export {
  LOGIN_CODE_TTL_MS,
  MAX_CHECKS_PER_CODE,
  MAX_SENDS_PER_IP_HOUR,
  MAX_SENDS_PER_PHONE_DAY,
  MAX_SENDS_PER_PHONE_WINDOW,
  PHONE_WINDOW_MS,
  codeUsable,
  phoneForLogin,
  sendBlockReason,
  type LoginSendRow,
} from "@/lib/agentLoginPolicy";

export const AGENT_LOGIN_NOT_CONFIGURED_ERROR =
  "Text sign-in isn't set up yet. Use the link we texted you to open your dashboard.";
export const AGENT_LOGIN_RATE_LIMIT_ERROR = "Too many codes requested. Try again in a few minutes.";

const DAY_MS = 24 * 60 * 60 * 1000;

/**
 * Requests a sign-in code by text. The response never reveals whether the
 * number belongs to an agent, and Twilio failures are swallowed after logging.
 */
export async function startAgentLogin(
  rawPhone: string,
  ip: string | null,
): Promise<{ ok: true } | { ok: false; error: string }> {
  const phone = phoneForLogin(rawPhone);
  if (!phone) return { ok: false, error: "Enter a 10-digit phone number." };
  if (!twilioVerifyConfigured()) {
    return { ok: false, error: AGENT_LOGIN_NOT_CONFIGURED_ERROR };
  }

  const now = new Date();
  const since = new Date(now.getTime() - DAY_MS);
  const recent = await db
    .select({
      phone: agentLoginCodes.phone,
      ip: agentLoginCodes.ip,
      createdAt: agentLoginCodes.createdAt,
    })
    .from(agentLoginCodes)
    .where(
      and(
        gte(agentLoginCodes.createdAt, since),
        ip
          ? or(eq(agentLoginCodes.phone, phone), eq(agentLoginCodes.ip, ip))
          : eq(agentLoginCodes.phone, phone),
      ),
    );
  if (sendBlockReason(recent, phone, ip, now)) {
    return { ok: false, error: AGENT_LOGIN_RATE_LIMIT_ERROR };
  }

  const [agent] = await db
    .select({ id: agents.id })
    .from(agents)
    .where(eq(agents.phone, normalizePhone(phone)))
    .limit(1);

  const [inserted] = await db
    .insert(agentLoginCodes)
    .values({
      phone,
      agentId: agent?.id ?? null,
      ip,
      expiresAt: new Date(now.getTime() + LOGIN_CODE_TTL_MS),
      sent: false,
    })
    .returning({ id: agentLoginCodes.id });

  if (agent && inserted) {
    let sent = false;
    try {
      sent = await sendVerificationCode(phone);
    } catch {
      sent = false;
    }
    if (sent) {
      await db.update(agentLoginCodes).set({ sent: true }).where(eq(agentLoginCodes.id, inserted.id));
    }
  }

  return { ok: true };
}

/**
 * Checks a texted code against the latest row for the phone and, when
 * approved, marks it consumed. Attempts are incremented before asking Twilio
 * so a burst of guesses can't race past MAX_CHECKS_PER_CODE.
 */
export async function verifyAgentLogin(
  rawPhone: string,
  code: string,
): Promise<{ ok: true; agentId: string } | { ok: false; error: string }> {
  const phone = phoneForLogin(rawPhone);
  const cleanCode = code.replace(/\s+/g, "");
  // One message for every failure, so a wrong code for a number on file reads
  // exactly like any code for a number that isn't.
  const staleError = "That code didn't work. Check it, or send a new one.";
  if (!phone || !/^\d{4,10}$/.test(cleanCode)) {
    return { ok: false, error: staleError };
  }

  const now = new Date();
  const [row] = await db
    .select()
    .from(agentLoginCodes)
    .where(eq(agentLoginCodes.phone, phone))
    .orderBy(desc(agentLoginCodes.createdAt))
    .limit(1);

  if (!row || !codeUsable(row, now) || row.agentId == null || !row.sent) {
    if (row) {
      await db
        .update(agentLoginCodes)
        .set({ attempts: sql`${agentLoginCodes.attempts} + 1` })
        .where(eq(agentLoginCodes.id, row.id));
    }
    return { ok: false, error: staleError };
  }

  const [claimed] = await db
    .update(agentLoginCodes)
    .set({ attempts: sql`${agentLoginCodes.attempts} + 1` })
    .where(and(eq(agentLoginCodes.id, row.id), lt(agentLoginCodes.attempts, MAX_CHECKS_PER_CODE)))
    .returning({ id: agentLoginCodes.id });
  if (!claimed) return { ok: false, error: staleError };

  const agentId = row.agentId;
  const approved = await checkVerificationCode(phone, cleanCode);
  if (!approved) return { ok: false, error: staleError };

  await db.update(agentLoginCodes).set({ consumedAt: now }).where(eq(agentLoginCodes.id, row.id));
  return { ok: true, agentId };
}
