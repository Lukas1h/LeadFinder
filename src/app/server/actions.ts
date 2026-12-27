"use server";

import { and, eq, ne } from "drizzle-orm";
import { revalidatePath } from "next/cache";
import { db } from "@/db";
import { imessageLines, markets, phones } from "@/db/schema";

/**
 * Writes for the Server page's phone assignment: which line a phone carries
 * (`phones.line_id`) and which market a line serves (`imessage_lines.market_key`).
 * The hub reads both back through /api/hub/v1/report, so a change here is what
 * the hub dashboard shows within a minute.
 *
 * Auth: the whole admin app sits behind Proxy's password gate (src/proxy.ts,
 * lib/adminSession.ts), which refuses every non-GET request without a signed
 * session — the same as every other action file in src/app.
 */

/**
 * Assigns a phone to a line, or clears it with `lineId: null`.
 *
 * A line can only be carried by one phone, so the line is first cleared from
 * any phone that still has it. Two ordered updates rather than a transaction
 * (the Neon HTTP driver has none): the worst a failure between them can do is
 * leave the line unassigned, which the next save fixes — never on two phones.
 */
export async function assignPhoneLine(phoneId: string, lineId: string | null): Promise<{ error?: string }> {
  const [phone] = await db.select({ id: phones.id }).from(phones).where(eq(phones.id, phoneId));
  if (!phone) return { error: "No phone with that id" };

  if (lineId) {
    const [line] = await db.select({ id: imessageLines.id }).from(imessageLines).where(eq(imessageLines.id, lineId));
    if (!line) return { error: "No line with that id" };
  }

  const now = new Date();
  if (lineId) {
    await db
      .update(phones)
      .set({ lineId: null, updatedAt: now })
      .where(and(eq(phones.lineId, lineId), ne(phones.id, phoneId)));
  }
  await db.update(phones).set({ lineId, updatedAt: now }).where(eq(phones.id, phoneId));

  revalidatePath("/server");
  return {};
}

/** Puts a line in a market, or takes it out with `marketKey: null`. */
export async function setLineMarket(lineId: string, marketKey: string | null): Promise<{ error?: string }> {
  if (marketKey) {
    const [market] = await db.select({ key: markets.key }).from(markets).where(eq(markets.key, marketKey));
    if (!market) return { error: `No market with the key "${marketKey}"` };
  }

  const updated = await db
    .update(imessageLines)
    .set({ marketKey })
    .where(eq(imessageLines.id, lineId))
    .returning({ id: imessageLines.id });
  if (updated.length === 0) return { error: "No line with that id" };

  revalidatePath("/server");
  revalidatePath("/markets");
  return {};
}

/**
 * The Server page's "Check delivery" button: a manual deliverability run
 * (lib/deliverability/check.ts) at any hour, skipping the 2-hour dedupe.
 * `lineId` limits the senders to that line (it still texts every other line
 * and the Twilio receiver, and they text nothing back). Check texts are
 * claimed regardless of send windows, pause or pacing.
 */
export async function runDeliverabilityCheck(lineId: string | null): Promise<{ error?: string; texts?: number }> {
  try {
    const { startDeliverabilityRun } = await import("@/lib/deliverability/check");
    const result = await startDeliverabilityRun("manual", {
      force: true,
      ...(lineId ? { onlyLineIds: [lineId] } : {}),
    });
    revalidatePath("/server");
    return { texts: result?.rows.length ?? 0 };
  } catch (err) {
    console.error("manual deliverability run failed", err);
    return { error: "Couldn't start the check" };
  }
}
