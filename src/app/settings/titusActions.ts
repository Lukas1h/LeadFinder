"use server";

import { desc, eq, or, sql } from "drizzle-orm";
import { revalidatePath } from "next/cache";
import { db } from "@/db";
import { appSettings, bookings, titusEvents } from "@/db/schema";
import { normalizePayLink, TITUS_WEBHOOK_URL } from "@/lib/titus/config";
import { loadTitusStatus } from "@/lib/titus/store";
import type { TitusStatus } from "@/lib/titus/types";

export type TitusOverview = Awaited<ReturnType<typeof getTitusOverview>>;

/** Settings card data: connection status, webhook URL, recent events and open checkouts. */
export async function getTitusOverview() {
  const [status, eventRows, openRows] = await Promise.all([
    loadTitusStatus(),
    db
      .select({
        id: titusEvents.id,
        type: titusEvents.type,
        status: titusEvents.status,
        address: bookings.address,
        receivedAt: titusEvents.receivedAt,
      })
      .from(titusEvents)
      .leftJoin(bookings, eq(bookings.id, titusEvents.bookingId))
      .orderBy(desc(titusEvents.receivedAt))
      .limit(8),
    db
      .select({ count: sql<number>`count(*)::int` })
      .from(bookings)
      .where(or(eq(bookings.titusStatus, "requires-payment"), eq(bookings.titusStatus, "processing"))),
  ]);

  return {
    status: status as TitusStatus,
    webhookUrl: TITUS_WEBHOOK_URL,
    events: eventRows.map((row) => ({
      id: row.id,
      type: row.type,
      status: row.status,
      address: row.address ?? "",
      receivedAt: row.receivedAt.toISOString(),
    })),
    openCheckouts: Number(openRows[0]?.count ?? 0),
  };
}

/** Saves (or clears, when blank) app_settings.titus_pay_link; rejects anything that isn't a Titus Financing link. */
export async function saveTitusPayLink(input: string): Promise<void> {
  const trimmed = input.trim();
  const payLink = trimmed ? normalizePayLink(trimmed) : null;
  if (trimmed && !payLink) {
    throw new Error("That isn't a Titus Financing link (https://www.gotitus.com/pay/…)");
  }
  await db
    .insert(appSettings)
    .values({ id: "singleton", titusPayLink: payLink })
    .onConflictDoUpdate({ target: appSettings.id, set: { titusPayLink: payLink } });
  revalidatePath("/settings");
}
