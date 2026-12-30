/**
 * Production wiring for YouTube auto-upload: the store, Dropbox source, Google
 * client and privacy setting, plus read-only deps for detection/dry runs that
 * must work before Google credentials exist.
 */
import { db } from "@/db";
import { appSettings, type YouTubePrivacy } from "@/db/schema";
import { youtubeConfigStatus } from "./config";
import { createDropboxVideoSource } from "./dropboxSource";
import { createGoogleYouTubeClient } from "./googleClient";
import { drizzleUploadStore } from "./store";
import { YouTubeError, type PipelineDeps, type YouTubeClient } from "./types";

const PRIVACY_VALUES: YouTubePrivacy[] = ["unlisted", "public", "private"];

export async function getYouTubePrivacy(): Promise<YouTubePrivacy> {
  const [row] = await db.select({ privacy: appSettings.youtubePrivacy }).from(appSettings).limit(1);
  return row?.privacy ?? "unlisted";
}

export async function setYouTubePrivacySetting(p: YouTubePrivacy): Promise<void> {
  if (!PRIVACY_VALUES.includes(p)) throw new Error(`Invalid YouTube privacy: ${String(p)}`);
  await db
    .insert(appSettings)
    .values({ id: "singleton", youtubePrivacy: p })
    .onConflictDoUpdate({ target: appSettings.id, set: { youtubePrivacy: p } });
}

/** Throws if anything tries to call YouTube — for detect/dry-run paths only. */
function unavailableYouTubeClient(): YouTubeClient {
  const fail = async (): Promise<never> => {
    throw new YouTubeError("YouTube uploads are not configured", "auth", false);
  };
  return {
    startSession: fail,
    putChunk: fail,
    querySession: fail,
    setThumbnail: fail,
    getPrivacy: fail,
    setPrivacy: fail,
  };
}

/** Production deps, or null when not configured (the feature is then inert). */
export function youtubeDeps(): PipelineDeps | null {
  if (!youtubeConfigStatus().configured) return null;
  return {
    store: drizzleUploadStore,
    source: createDropboxVideoSource(),
    youtube: createGoogleYouTubeClient(),
    privacy: getYouTubePrivacy,
  };
}

/**
 * Same, but with a YouTube client that throws if called: for detection/admin
 * paths that must work even before the token exists (e.g. listing what WOULD
 * upload).
 */
export function youtubeReadDeps(): PipelineDeps {
  return {
    store: drizzleUploadStore,
    source: createDropboxVideoSource(),
    youtube: unavailableYouTubeClient(),
    privacy: getYouTubePrivacy,
  };
}
