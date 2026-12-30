import type { YouTubeUpload } from "@/db/schema";
import { isLinkVisibleToAgent, youtubeUrl } from "@/lib/youtube/meta";
import { detectBookingVideos, runUploads } from "@/lib/youtube/pipeline";
import { drizzleUploadStore } from "@/lib/youtube/store";
import { youtubeDeps } from "@/lib/youtube";

export type VideoLink = { state: "ready"; url: string } | { state: "pending" };

/** Newest first; rows are the newest versions found for a file. */
function newestFirst(rows: YouTubeUpload[]): YouTubeUpload[] {
  return [...rows].sort((a, b) => {
    const byCreated = b.createdAt.getTime() - a.createdAt.getTime();
    if (byCreated !== 0) return byCreated;
    return b.id.localeCompare(a.id);
  });
}

/**
 * "Link for MLS" per gallery video. For each video, the newest non-ignored
 * upload row (matched by Dropbox file id, falling back to file name) is
 * "ready" when agents may see it and "pending" while it exists but isn't
 * visible yet. Videos with no row have no entry. Keyed by video file name.
 */
export async function loadVideoLinks(
  bookingId: string,
  videos: { name: string; id?: string }[],
): Promise<Record<string, VideoLink>> {
  if (videos.length === 0) return {};
  const rows = newestFirst(
    (await drizzleUploadStore.listForBooking(bookingId)).filter((row) => row.status !== "ignored"),
  );
  const out: Record<string, VideoLink> = {};
  for (const video of videos) {
    const row =
      (video.id ? rows.find((candidate) => candidate.dropboxFileId === video.id) : undefined) ??
      rows.find((candidate) => candidate.fileName === video.name);
    if (!row) continue;
    if (isLinkVisibleToAgent(row) && row.youtubeVideoId) {
      out[video.name] = { state: "ready", url: row.youtubeUrl || youtubeUrl(row.youtubeVideoId) };
    } else {
      out[video.name] = { state: "pending" };
    }
  }
  return out;
}

/**
 * Detect videos in a freshly delivered gallery folder and start uploading
 * what fits in the background budget. Inert when Google isn't configured.
 * Never throws: gallery creation must not depend on YouTube.
 */
export async function queueBookingVideos(bookingId: string): Promise<void> {
  try {
    const deps = youtubeDeps();
    if (!deps) return;
    await detectBookingVideos(deps, bookingId);
    await runUploads(deps, { deadline: Date.now() + 240_000 });
  } catch (err) {
    console.error("youtube: queueBookingVideos failed", err);
  }
}
