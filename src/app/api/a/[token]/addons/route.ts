import { NextRequest, NextResponse } from "next/server";
import { and, eq } from "drizzle-orm";
import { db } from "@/db";
import {
  agentDashboards,
  agents,
  bookingLineItems,
  bookingMedia,
  bookings,
  listings,
} from "@/db/schema";
import {
  ADDON_FLYERS,
  ADDON_SOCIAL_VIDEO,
  resolveFlyersPrice,
} from "@/lib/agentDashboard";
import { notifyAddOnRequested } from "@/lib/push";

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * Requests an add-on for one of the agent's bookings: records the request as
 * a draft booking_media row (idempotent), adds the line item once when the
 * booking isn't paid yet, and notifies Lukas.
 */
export async function POST(req: NextRequest, { params }: { params: Promise<{ token: string }> }) {
  const { token } = await params;
  if (!token) return NextResponse.json({ error: "Not found" }, { status: 404 });

  const [dashboard] = await db
    .select({ agentId: agentDashboards.agentId, details: agentDashboards.details })
    .from(agentDashboards)
    .where(eq(agentDashboards.token, token))
    .limit(1);
  if (!dashboard) return NextResponse.json({ error: "Not found" }, { status: 404 });

  let body: unknown;
  try {
    body = await req.json();
  } catch {
    return NextResponse.json({ error: "Invalid JSON body" }, { status: 400 });
  }
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    return NextResponse.json({ error: "Invalid request body" }, { status: 400 });
  }
  const { bookingId, key } = body as { bookingId?: unknown; key?: unknown };

  if (typeof bookingId !== "string" || !UUID_RE.test(bookingId)) {
    return NextResponse.json({ error: "bookingId is required" }, { status: 400 });
  }
  if (key !== "social_video" && key !== "flyers") {
    return NextResponse.json({ error: "Unknown add-on" }, { status: 400 });
  }

  const [booking] = await db
    .select({
      id: bookings.id,
      stage: bookings.stage,
      paidAt: bookings.paidAt,
      address: bookings.address,
      city: bookings.city,
      state: bookings.state,
      listingAddress: listings.address,
      listingCity: listings.city,
      listingState: listings.state,
    })
    .from(bookings)
    .leftJoin(listings, eq(listings.id, bookings.listingId))
    .where(and(eq(bookings.id, bookingId), eq(bookings.contactAgentId, dashboard.agentId)))
    .limit(1);
  if (!booking) return NextResponse.json({ error: "Not found" }, { status: 404 });

  const isSocialVideo = key === "social_video";
  const kind = isSocialVideo ? ADDON_SOCIAL_VIDEO.mediaKind : ADDON_FLYERS.mediaKind;
  const label = isSocialVideo ? ADDON_SOCIAL_VIDEO.label : ADDON_FLYERS.label;
  const description = isSocialVideo ? ADDON_SOCIAL_VIDEO.lineItemDescription : ADDON_FLYERS.lineItemDescription;
  const price = isSocialVideo
    ? ADDON_SOCIAL_VIDEO.price
    : await resolveFlyersPrice({
        city: booking.listingCity ?? booking.city,
        state: booking.listingState ?? booking.state,
      });

  const existingMedia = await db
    .select({ data: bookingMedia.data })
    .from(bookingMedia)
    .where(
      and(
        eq(bookingMedia.bookingId, bookingId),
        eq(bookingMedia.kind, kind),
        eq(bookingMedia.status, "draft"),
      ),
    );
  const alreadyRequested = existingMedia.some(
    (row) => Boolean((row.data as { requested?: unknown } | null | undefined)?.requested),
  );

  if (!alreadyRequested) {
    await db.insert(bookingMedia).values({
      bookingId,
      kind,
      status: "draft",
      data: { requested: true, label, price },
    });
  }

  // Never touch a paid (completed) booking's line items — only the request
  // row above records it for Lukas to bill separately.
  const paid = booking.stage === "completed" || booking.paidAt != null;
  if (!paid) {
    const existingItems = await db
      .select({ id: bookingLineItems.id })
      .from(bookingLineItems)
      .where(
        and(
          eq(bookingLineItems.bookingId, bookingId),
          eq(bookingLineItems.description, description),
        ),
      )
      .limit(1);
    if (existingItems.length === 0) {
      await db.insert(bookingLineItems).values({ bookingId, description, amount: price });
    }
  }

  if (!alreadyRequested) {
    const [agentRow] = await db
      .select({ name: agents.name })
      .from(agents)
      .where(eq(agents.id, dashboard.agentId))
      .limit(1);
    const agentName = dashboard.details?.name?.trim() || agentRow?.name?.trim() || "";
    const address = booking.listingAddress ?? booking.address ?? "";
    await notifyAddOnRequested(agentName, address, label).catch((err) => {
      console.error("agent dashboard addons: push failed", err);
    });
  }

  return NextResponse.json({ ok: true });
}
