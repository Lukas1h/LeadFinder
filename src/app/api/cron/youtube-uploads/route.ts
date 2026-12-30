import { NextRequest, NextResponse } from "next/server";
import { youtubeConfigStatus, autoSweepSince } from "@/lib/youtube/config";
import { youtubeDeps, youtubeReadDeps } from "@/lib/youtube";
import { buildMetadata } from "@/lib/youtube/meta";
import { runSweep } from "@/lib/youtube/pipeline";
import { drizzleUploadStore } from "@/lib/youtube/store";

// Vercel's Fluid ceiling; a run uploads as many chunks as fit and leaves the
// rest for the next ten-minute run.
export const maxDuration = 300;
const SAFETY_MS = 40_000;

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

interface DryRunVideo {
  name: string;
  size: number;
  id: string;
  alreadyTracked: boolean;
  title: string;
  description: string;
}

interface DryRunBooking {
  bookingId: string;
  address: string;
  videos: DryRunVideo[];
}

/**
 * Uploads delivered-gallery videos to YouTube (src/lib/youtube): detects new
 * videos for recent bookings, uploads within the time budget, and checks
 * privacy. Runs every ten minutes (vercel.json).
 *
 * `?dryRun=1` lists what would upload (no writes, no uploads), optionally for
 * one `?booking=<uuid>` on any date; it works before Google is configured.
 */
export async function GET(request: NextRequest) {
  const authHeader = request.headers.get("authorization");
  if (authHeader !== `Bearer ${process.env.CRON_SECRET}`) {
    return NextResponse.json({ error: "unauthorized" }, { status: 401 });
  }

  const url = new URL(request.url);
  const dryRun = url.searchParams.get("dryRun") === "1";
  if (dryRun) {
    const bookingParam = url.searchParams.get("booking")?.trim() || null;
    if (bookingParam && !UUID_RE.test(bookingParam)) {
      return NextResponse.json({ error: "booking must be a uuid" }, { status: 400 });
    }

    const now = new Date();
    const deps = youtubeReadDeps();
    const bookingIds = bookingParam
      ? [bookingParam]
      : await drizzleUploadStore.sweepBookingIds(autoSweepSince(), now);
    const privacy = await deps.privacy();
    const result: DryRunBooking[] = [];
    for (const bookingId of bookingIds) {
      const booking = await deps.store.booking(bookingId);
      if (!booking) continue;
      const folderVideos = await deps.source.listFolderVideos(booking.dropboxFolderLink);
      const rows = await deps.store.listForBooking(bookingId);
      const siblings = folderVideos.map((video) => video.name);
      const videos: DryRunVideo[] = folderVideos.map((video) => {
        const metadata = buildMetadata(booking, video.name, siblings, privacy);
        return {
          name: video.name,
          size: video.size,
          id: video.id,
          alreadyTracked: rows.some(
            (row) => row.dropboxFileId === video.id && row.contentHash === video.contentHash,
          ),
          title: metadata.title,
          description: metadata.description,
        };
      });
      result.push({ bookingId, address: booking.address, videos });
    }
    return NextResponse.json(result);
  }

  const deadline = Date.now() + maxDuration * 1000 - SAFETY_MS;
  const deps = youtubeDeps();
  if (!deps) {
    return NextResponse.json({ enabled: false, missing: youtubeConfigStatus().missing });
  }
  const summary = await runSweep(deps, { deadline, since: autoSweepSince() });
  return NextResponse.json(summary);
}
