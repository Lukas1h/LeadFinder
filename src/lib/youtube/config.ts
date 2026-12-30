/**
 * YouTube auto-upload configuration: the three Google env vars, whether the
 * feature is active, and the date floor for the automatic sweep (so videos
 * Lukas already uploaded by hand before this shipped aren't duplicated).
 */

export const YOUTUBE_ENV = ["YOUTUBE_CLIENT_ID", "YOUTUBE_CLIENT_SECRET", "YOUTUBE_REFRESH_TOKEN"] as const;

export interface YouTubeConfigStatus {
  configured: boolean;
  missing: string[];
  /** Whether the OAuth start route can run (client id + secret set). */
  canStartOAuth: boolean;
}

export function youtubeConfigStatus(): YouTubeConfigStatus {
  const missing = YOUTUBE_ENV.filter((key) => !process.env[key]?.trim());
  const hasClientId = Boolean(process.env.YOUTUBE_CLIENT_ID?.trim());
  const hasClientSecret = Boolean(process.env.YOUTUBE_CLIENT_SECRET?.trim());
  return {
    configured: missing.length === 0,
    missing,
    canStartOAuth: hasClientId && hasClientSecret,
  };
}

const DEFAULT_AUTO_SINCE = "2026-12-30";

/**
 * Auto-sweep only galleries delivered on/after this (YOUTUBE_AUTO_SINCE env,
 * ISO date, default "2026-12-30"); older ones only via "Find videos" in the
 * booking dialog, so videos Lukas already uploaded by hand aren't duplicated.
 */
export function autoSweepSince(): Date {
  const raw = process.env.YOUTUBE_AUTO_SINCE?.trim();
  if (raw) {
    const parsed = new Date(raw);
    if (!Number.isNaN(parsed.getTime())) return parsed;
  }
  return new Date(`${DEFAULT_AUTO_SINCE}T00:00:00.000Z`);
}

export const YOUTUBE_SCOPES = ["https://www.googleapis.com/auth/youtube"];
