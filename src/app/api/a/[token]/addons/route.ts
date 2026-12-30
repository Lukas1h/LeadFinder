import { NextRequest, NextResponse } from "next/server";
import { and, desc, eq } from "drizzle-orm";
import { db } from "@/db";
import {
  agentDashboards,
  agents,
  bookingLineItems,
  bookingMedia,
  bookingRequests,
  bookings,
  listings,
} from "@/db/schema";
import { loadBookingAddOns } from "@/lib/agentDashboard";
import {
  addOnLineDescription,
  addOnPriceFor,
  flyersPrice,
  normalizeAddOnKey,
  normalizeFlyerQuantity,
} from "@/lib/bookingMenu";
import { notifyAddOnRequested } from "@/lib/push";

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * Requests an add-on for one of the agent's bookings: records the request as
 * a draft booking_media row for the after-shoot add-ons (idempotent), adds the
 * line item once when the booking isn't paid yet, and notifies Lukas.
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
  const { bookingId, key: rawKey, quantity } = body as { bookingId?: unknown; key?: unknown; quantity?: unknown };

  if (typeof bookingId !== "string" || !UUID_RE.test(bookingId)) {
    return NextResponse.json({ error: "bookingId is required" }, { status: 400 });
  }
  const addOnKey = normalizeAddOnKey(rawKey);
  if (!addOnKey) {
    return NextResponse.json({ error: "Unknown add-on" }, { status: 400 });
  }

  const [booking] = await db
    .select({
      id: bookings.id,
      stage: bookings.stage,
      createdAt: bookings.createdAt,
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

  const addOnData = await loadBookingAddOns(booking, dashboard.agentId);
  const addOn = addOnData.menu.addOns.find((a) => a.key === addOnKey);
  const alreadyRequested =
    addOnData.requested.has(addOnKey) || (addOnKey === "socialKit" && addOnData.included.length > 0);
  const isOffered = addOnData.offered.some((a) => a.key === addOnKey);
  if (!addOn || (!isOffered && !alreadyRequested)) {
    return NextResponse.json({ error: "That add-on isn't available for this booking." }, { status: 400 });
  }

  const flyerQuantity = normalizeFlyerQuantity(quantity);
  const price =
    addOnKey === "flyers"
      ? flyersPrice(addOnData.menu.prices, flyerQuantity)
      : addOnPriceFor(addOnData.menu, addOnData.packageKey, addOnKey, flyerQuantity);
  const label = addOnLineDescription(addOnKey, addOn.name, flyerQuantity);
  const description = `${label} (add-on)`;

  const mediaKind = addOnKey === "reel" ? "video" : addOnKey === "flyers" ? "flyer" : null;
  if (mediaKind && !alreadyRequested) {
    await db.insert(bookingMedia).values({
      bookingId,
      kind: mediaKind,
      status: "draft",
      data: {
        requested: true,
        label,
        price,
        addOnKey,
        ...(addOnKey === "flyers" ? { quantity: flyerQuantity } : {}),
      },
    });
  }

  if (addOnKey === "socialKit") {
    if (!alreadyRequested) {
      const [request] = await db
        .select({ id: bookingRequests.id, addOns: bookingRequests.addOns })
        .from(bookingRequests)
        .where(eq(bookingRequests.bookingId, bookingId))
        .orderBy(desc(bookingRequests.createdAt))
        .limit(1);
      if (request) {
        const existing = request.addOns ?? [];
        if (!existing.includes("socialKit")) {
          await db
            .update(bookingRequests)
            .set({ addOns: [...existing, "socialKit"] })
            .where(eq(bookingRequests.id, request.id));
        }
      }
    }
  } else {
    // Never touch a paid (completed) booking's line items — only the request
    // row above records it for Lukas to bill separately.
    const paid = booking.stage === "completed" || booking.paidAt != null;
    // Already requested = already billed: a repeat (another flyer run) doesn't add a second line.
    if (!paid && !alreadyRequested) {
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
