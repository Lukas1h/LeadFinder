import type { Metadata, Viewport } from "next";
import { bookingFormDays, loadBookingFormContext } from "@/lib/bookingRequests";
import { BookingPage } from "./BookingPage";

// A fresh navigation from outside the app (an agent page, the main site), like the agent page.
export const instant = false;

export const viewport: Viewport = { themeColor: "#ffffff" };

export const metadata: Metadata = {
  title: "Book a Shoot | Hahn Media",
  description:
    "Book real estate photography, drone and walkthrough video in Oregon, Washington or Sacramento. Pick what you need, where and which days work. Photos edited by hand and delivered the next morning.",
  alternates: { canonical: "https://www.lukashahn.media/book" },
};

/**
 * The booking form (lib/bookingRequests.ts). ?p=<agent page slug> prefills the
 * agent and that page's prices; ?a=<area slug> an area page's. Served at
 * lukashahn.media/book (the main site forwards it) and r.lukashahn.media/book.
 */
export default async function Page({ searchParams }: { searchParams: Promise<{ p?: string; a?: string }> }) {
  const sp = await searchParams;
  const ctx = await loadBookingFormContext({ p: sp.p, a: sp.a });
  return (
    <BookingPage
      p={ctx.slug}
      a={ctx.areaSlug}
      area={ctx.area}
      agentName={ctx.agentName}
      agentPhone={ctx.agentPhone}
      lukasPhone={ctx.lukasPhone}
      // The plain /book (main site) doesn't know the area yet: no prices on the
      // tiles; the booking is priced from the address's market on submit.
      prices={ctx.slug || ctx.areaSlug ? { listingPackage: ctx.prices.listingPackage, photo: ctx.prices.photo, zillow3d: ctx.prices.zillow3d, drone: ctx.prices.drone, video: ctx.prices.video, bundle: ctx.prices.bundle } : null}
      days={bookingFormDays()}
      backHref={ctx.slug ? `/portfolio/${ctx.slug}` : ctx.areaSlug ? `https://www.lukashahn.media/${ctx.areaSlug}` : "https://www.lukashahn.media"}
    />
  );
}
