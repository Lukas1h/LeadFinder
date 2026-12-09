import { NextRequest, NextResponse } from "next/server";
import { eq } from "drizzle-orm";
import { db } from "@/db";
import { bookings } from "@/db/schema";
import { areaPageContent, getAreaPage } from "@/lib/areaPages";
import { getGalleryThumbnail, listGalleryMedia } from "@/lib/dropbox";
import { listingCardPhotoNames } from "@/lib/listingCardPhotos";

/**
 * A "Recent listings" card photo on a public area page (src/app/area) — the
 * agent page's route (api/portfolio/[slug]/listing-photo) for an area: only
 * for a booking the page lists now, only a photo its card shows.
 */
export async function GET(req: NextRequest, { params }: { params: Promise<{ slug: string }> }) {
  const { slug } = await params;
  const bookingId = req.nextUrl.searchParams.get("bookingId");
  const name = req.nextUrl.searchParams.get("name");
  if (!bookingId || !name) return NextResponse.json({ error: "bookingId and name are required" }, { status: 400 });

  const page = await getAreaPage(slug);
  const referenced = page ? (await areaPageContent(page)).listings?.some((l) => l.bookingId === bookingId) : false;
  if (!referenced) return NextResponse.json({ error: "Not found" }, { status: 404 });

  const [booking] = await db.select({ dropboxFolderLink: bookings.dropboxFolderLink, highlightPhotos: bookings.highlightPhotos }).from(bookings).where(eq(bookings.id, bookingId));
  if (!booking?.dropboxFolderLink) return NextResponse.json({ error: "Not found" }, { status: 404 });

  // Only the photos that card actually shows, never an arbitrary file from the folder.
  const [{ photos }, shown] = await Promise.all([listGalleryMedia(booking.dropboxFolderLink), listingCardPhotoNames(booking.dropboxFolderLink, booking.highlightPhotos)]);
  const photo = shown.includes(name) ? photos.find((p) => p.name === name) : undefined;
  if (!photo) return NextResponse.json({ error: "Not found" }, { status: 404 });

  try {
    const bytes = await getGalleryThumbnail(photo.pathLower, "w960h640");
    return new NextResponse(new Uint8Array(bytes), {
      headers: { "Content-Type": "image/jpeg", "Cache-Control": "public, max-age=86400", "CDN-Cache-Control": "public, max-age=604800, stale-while-revalidate=86400" },
    });
  } catch (err) {
    console.error("area page listing photo: thumbnail failed", err);
    return NextResponse.json({ error: "Couldn't load that photo" }, { status: 502 });
  }
}
