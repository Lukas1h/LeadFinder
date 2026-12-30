"use server";

import { desc, eq, sql } from "drizzle-orm";
import { revalidatePath } from "next/cache";
import { after } from "next/server";
import { db } from "@/db";
import {
  bookings,
  listings,
  youtubeUploads,
  YOUTUBE_UPLOAD_STATUSES,
  type YouTubeErrorKind,
  type YouTubePrivacy,
  type YouTubeUpload,
  type YouTubeUploadStatus,
} from "@/db/schema";
import { youtubeConfigStatus } from "@/lib/youtube/config";
import { getYouTubePrivacy, setYouTubePrivacySetting, youtubeDeps, youtubeReadDeps } from "@/lib/youtube";
import { isLinkVisibleToAgent } from "@/lib/youtube/meta";
import {
  attachExistingVideo,
  detectBookingVideos,
  ignoreUpload,
  retryUpload,
  runUploads,
} from "@/lib/youtube/pipeline";
import { drizzleUploadStore } from "@/lib/youtube/store";

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const PRIVACY_VALUES: readonly YouTubePrivacy[] = ["unlisted", "public", "private"];

export interface AdminYouTubeRow {
  id: string;
  fileName: string;
  status: YouTubeUploadStatus;
  sizeBytes: number;
  uploadedBytes: number;
  youtubeUrl: string | null;
  youtubePrivacy: YouTubePrivacy | null;
  requestedPrivacy: YouTubePrivacy | null;
  errorKind: YouTubeErrorKind | null;
  lastError: string | null;
  nextAttemptAt: string | null;
  thumbnailStatus: string | null;
  manual: boolean;
  visibleToAgent: boolean;
  createdAt: string;
}

export interface AdminYouTubeState {
  configured: boolean;
  missing: string[];
  privacy: YouTubePrivacy;
  rows: AdminYouTubeRow[];
}

function toAdminRow(row: YouTubeUpload): AdminYouTubeRow {
  return {
    id: row.id,
    fileName: row.fileName,
    status: row.status,
    sizeBytes: row.sizeBytes,
    uploadedBytes: row.uploadedBytes,
    youtubeUrl: row.youtubeUrl,
    youtubePrivacy: row.youtubePrivacy,
    requestedPrivacy: row.requestedPrivacy,
    errorKind: row.errorKind,
    lastError: row.lastError,
    nextAttemptAt: row.nextAttemptAt ? row.nextAttemptAt.toISOString() : null,
    thumbnailStatus: row.thumbnailStatus,
    manual: row.manual,
    visibleToAgent: isLinkVisibleToAgent(row),
    createdAt: row.createdAt.toISOString(),
  };
}

async function stateForBooking(bookingId: string): Promise<AdminYouTubeState> {
  const [rows, privacy, config] = await Promise.all([
    drizzleUploadStore.listForBooking(bookingId),
    getYouTubePrivacy(),
    Promise.resolve(youtubeConfigStatus()),
  ]);
  rows.sort((a, b) => {
    const aIgnored = a.status === "ignored" ? 1 : 0;
    const bIgnored = b.status === "ignored" ? 1 : 0;
    if (aIgnored !== bIgnored) return aIgnored - bIgnored;
    return b.createdAt.getTime() - a.createdAt.getTime();
  });
  return {
    configured: config.configured,
    missing: config.missing,
    privacy,
    rows: rows.map(toAdminRow),
  };
}

function scheduleUploads(): void {
  const deps = youtubeDeps();
  if (!deps) return;
  after(() =>
    runUploads(deps, { deadline: Date.now() + 240_000 }).catch((err) =>
      console.error("youtube: background upload failed", err),
    ),
  );
}

export async function getBookingYouTube(bookingId: string): Promise<AdminYouTubeState> {
  if (!UUID_RE.test(bookingId)) throw new Error("Invalid booking id");
  return stateForBooking(bookingId);
}

export async function findBookingVideos(bookingId: string): Promise<AdminYouTubeState> {
  if (!UUID_RE.test(bookingId)) throw new Error("Invalid booking id");
  await detectBookingVideos(youtubeReadDeps(), bookingId);
  scheduleUploads();
  return stateForBooking(bookingId);
}

export async function retryYouTubeUpload(id: string): Promise<AdminYouTubeState> {
  if (!UUID_RE.test(id)) throw new Error("Invalid upload id");
  const existing = await drizzleUploadStore.get(id);
  if (!existing) throw new Error("Upload not found");
  await retryUpload({ store: drizzleUploadStore, now: () => new Date() }, id);
  scheduleUploads();
  return stateForBooking(existing.bookingId);
}

export async function ignoreYouTubeUpload(id: string): Promise<AdminYouTubeState> {
  if (!UUID_RE.test(id)) throw new Error("Invalid upload id");
  const existing = await drizzleUploadStore.get(id);
  if (!existing) throw new Error("Upload not found");
  await ignoreUpload({ store: drizzleUploadStore, now: () => new Date() }, id);
  return stateForBooking(existing.bookingId);
}

export async function attachYouTubeLink(
  id: string,
  url: string,
): Promise<AdminYouTubeState | { error: string }> {
  if (!UUID_RE.test(id)) return { error: "Invalid upload id" };
  if (typeof url !== "string") return { error: "Not a YouTube link" };
  const existing = await drizzleUploadStore.get(id);
  if (!existing) return { error: "Upload not found" };
  try {
    await attachExistingVideo({ store: drizzleUploadStore, now: () => new Date() }, id, url);
  } catch (err) {
    return { error: err instanceof Error ? err.message : "Couldn't attach that link" };
  }
  return stateForBooking(existing.bookingId);
}

export async function setYouTubePrivacy(privacy: YouTubePrivacy): Promise<void> {
  if (!PRIVACY_VALUES.includes(privacy)) {
    throw new Error("Privacy must be unlisted, public, or private");
  }
  await setYouTubePrivacySetting(privacy);
  revalidatePath("/settings");
}

export async function getYouTubeOverview(): Promise<{
  configured: boolean;
  missing: string[];
  canStartOAuth: boolean;
  privacy: YouTubePrivacy;
  counts: Record<YouTubeUploadStatus, number>;
  failed: {
    id: string;
    bookingId: string;
    address: string;
    fileName: string;
    errorKind: string | null;
    lastError: string | null;
  }[];
}> {
  const [config, privacy, countRows, failedRows] = await Promise.all([
    Promise.resolve(youtubeConfigStatus()),
    getYouTubePrivacy(),
    db
      .select({ status: youtubeUploads.status, count: sql<number>`count(*)::int` })
      .from(youtubeUploads)
      .groupBy(youtubeUploads.status),
    db
      .select({
        id: youtubeUploads.id,
        bookingId: youtubeUploads.bookingId,
        listingAddress: listings.address,
        bookingAddress: bookings.address,
        fileName: youtubeUploads.fileName,
        errorKind: youtubeUploads.errorKind,
        lastError: youtubeUploads.lastError,
      })
      .from(youtubeUploads)
      .leftJoin(bookings, eq(bookings.id, youtubeUploads.bookingId))
      .leftJoin(listings, eq(listings.id, bookings.listingId))
      .where(eq(youtubeUploads.status, "failed"))
      .orderBy(desc(youtubeUploads.updatedAt))
      .limit(100),
  ]);
  const counts = Object.fromEntries(YOUTUBE_UPLOAD_STATUSES.map((status) => [status, 0])) as Record<
    YouTubeUploadStatus,
    number
  >;
  for (const row of countRows) counts[row.status] = Number(row.count) || 0;
  return {
    configured: config.configured,
    missing: config.missing,
    canStartOAuth: config.canStartOAuth,
    privacy,
    counts,
    failed: failedRows.map((row) => ({
      id: row.id,
      bookingId: row.bookingId,
      address: row.listingAddress ?? row.bookingAddress ?? "",
      fileName: row.fileName,
      errorKind: row.errorKind ?? null,
      lastError: row.lastError ?? null,
    })),
  };
}
