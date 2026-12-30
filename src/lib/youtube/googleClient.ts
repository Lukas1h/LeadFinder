/**
 * The production YouTube Data API v3 client for the auto-upload pipeline.
 * Plain fetch (no googleapis package): one refresh-token OAuth dance, resumable
 * uploads, and the handful of status/thumbnail calls the pipeline needs.
 * Secrets (tokens, the refresh token) are never logged or put into errors.
 */
import { YOUTUBE_ENV } from "./config";
import {
  YouTubeError,
  type SessionProgress,
  type VideoMetadata,
  type YouTubeClient,
  type YouTubePrivacy,
} from "./types";

const TOKEN_URL = "https://oauth2.googleapis.com/token";
const UPLOAD_URL = "https://www.googleapis.com/upload/youtube/v3/videos?uploadType=resumable&part=snippet,status&notifySubscribers=false";
const VIDEOS_URL = "https://www.googleapis.com/youtube/v3/videos";

const QUOTA_REASONS = new Set([
  "quotaexceeded",
  "dailylimitexceeded",
  "uploadlimitexceeded",
  "ratelimitexceeded",
  "userratelimitexceeded",
]);

interface CachedToken {
  /** Client id + refresh token the token was minted for, so a changed env never reuses it. */
  key: string;
  token: string;
  expiresAt: number;
}

let cachedToken: CachedToken | null = null;

function clearCachedToken(): void {
  cachedToken = null;
}

function asPrivacy(value: unknown): YouTubePrivacy | null {
  return value === "public" || value === "unlisted" || value === "private" ? value : null;
}

/**
 * Maps a non-success YouTube API response to a YouTubeError. `sessionCall` is
 * true for putChunk/querySession, where 404/410 means the resumable session is
 * gone and the pipeline should start a new one. Exported for tests.
 */
export function toYouTubeError(status: number, body: string, sessionCall = false): YouTubeError {
  let reason: string | undefined;
  let message: string | undefined;
  try {
    const parsed = JSON.parse(body) as {
      error?: { errors?: Array<{ reason?: string; message?: string }>; message?: string };
    };
    const first = parsed.error?.errors?.[0];
    reason = first?.reason ?? undefined;
    message = first?.message ?? parsed.error?.message ?? undefined;
  } catch {
    // Proxies sometimes return HTML; the status code still tells us enough.
  }
  const detail = (message ?? (reason || body || "")).trim().slice(0, 500);
  const reasonLower = (reason ?? "").toLowerCase();

  if (status === 401) {
    return new YouTubeError(
      "YouTube sign-in expired or was revoked: reconnect it in Settings → YouTube",
      "auth",
      false
    );
  }
  if (status === 403 && QUOTA_REASONS.has(reasonLower)) {
    return new YouTubeError(`YouTube quota exceeded${reason ? ` (${reason})` : ""}`, "quota", true);
  }
  if (status === 403) {
    return new YouTubeError(
      detail ? `YouTube refused the request: ${detail}` : "YouTube refused the request (403)",
      "rejected",
      false
    );
  }
  if (status === 413 || reasonLower.includes("toolarge") || reasonLower.includes("filesize")) {
    return new YouTubeError(detail || "The video file is too large for YouTube", "too_large", false);
  }
  if (status === 400) {
    const why = reason ? (detail && detail !== reason ? `${reason}: ${detail}` : reason) : detail || "bad request";
    return new YouTubeError(`YouTube rejected the request: ${why}`, "rejected", false);
  }
  if (status === 404 || status === 410) {
    if (sessionCall) {
      return new YouTubeError("The YouTube upload session has expired", "other", true, true);
    }
    return new YouTubeError(detail || "YouTube could not find that video", "missing", false);
  }
  if (status === 408 || status === 429 || status >= 500) {
    return new YouTubeError(detail || `YouTube is having trouble (HTTP ${status})`, "other", true);
  }
  if (status >= 400) {
    return new YouTubeError(detail || `YouTube rejected the request (HTTP ${status})`, "rejected", false);
  }
  return new YouTubeError(detail || `YouTube request failed (HTTP ${status})`, "other", false);
}

export function createGoogleYouTubeClient(env: Record<string, string | undefined> = process.env): YouTubeClient {
  function requireEnv(): { clientId: string; clientSecret: string; refreshToken: string } {
    const missing = YOUTUBE_ENV.filter((key) => !env[key]?.trim());
    if (missing.length > 0) {
      throw new YouTubeError(`YouTube is not configured: missing ${missing.join(", ")}`, "auth", false);
    }
    return {
      clientId: env.YOUTUBE_CLIENT_ID!.trim(),
      clientSecret: env.YOUTUBE_CLIENT_SECRET!.trim(),
      refreshToken: env.YOUTUBE_REFRESH_TOKEN!.trim(),
    };
  }

  async function getAccessToken(): Promise<string> {
    const { clientId, clientSecret, refreshToken } = requireEnv();
    const key = `${clientId}\n${refreshToken}`;
    if (cachedToken && cachedToken.key === key && Date.now() < cachedToken.expiresAt - 60_000) {
      return cachedToken.token;
    }

    const form = new URLSearchParams({
      grant_type: "refresh_token",
      client_id: clientId,
      client_secret: clientSecret,
      refresh_token: refreshToken,
    });
    let res: Response;
    try {
      res = await fetch(TOKEN_URL, {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
        body: form.toString(),
        cache: "no-store",
      });
    } catch {
      throw new YouTubeError("Could not reach Google to refresh the YouTube sign-in", "other", true);
    }

    const text = await res.text().catch(() => "");
    let parsed: { access_token?: unknown; expires_in?: unknown; error?: unknown } = {};
    try {
      parsed = JSON.parse(text) as typeof parsed;
    } catch {
      // handled by the !res.ok branch below
    }

    if (!res.ok) {
      if (res.status === 400 || res.status === 401 || parsed.error === "invalid_grant") {
        throw new YouTubeError(
          "YouTube sign-in expired or was revoked: reconnect it in Settings → YouTube",
          "auth",
          false
        );
      }
      throw new YouTubeError(
        `Could not refresh the YouTube sign-in (HTTP ${res.status})`,
        "other",
        res.status === 429 || res.status >= 500
      );
    }
    if (typeof parsed.access_token !== "string" || !parsed.access_token) {
      throw new YouTubeError("YouTube sign-in response had no access token", "auth", false);
    }
    const expiresIn = typeof parsed.expires_in === "number" && parsed.expires_in > 0 ? parsed.expires_in : 3600;
    cachedToken = {
      key,
      token: parsed.access_token,
      expiresAt: Date.now() + expiresIn * 1000,
    };
    return parsed.access_token;
  }

  /** Authorized fetch; a 401 drops the cached token, refreshes once and retries once. */
  async function authFetch(url: string, buildInit: (token: string) => RequestInit): Promise<Response> {
    const attempt = async (token: string): Promise<Response> => {
      try {
        return await fetch(url, { cache: "no-store", ...buildInit(token) });
      } catch {
        throw new YouTubeError("Could not reach YouTube (network error)", "other", true);
      }
    };
    let res = await attempt(await getAccessToken());
    if (res.status === 401) {
      await res.body?.cancel().catch(() => {});
      clearCachedToken();
      res = await attempt(await getAccessToken());
    }
    return res;
  }

  async function handleSessionResponse(res: Response): Promise<SessionProgress> {
    if (res.status === 308) {
      const range = res.headers.get("range");
      await res.body?.cancel().catch(() => {});
      let received = 0;
      const match = range ? /bytes=0-(\d+)/i.exec(range) : null;
      if (match) received = Number(match[1]) + 1;
      return { done: false, received };
    }
    if (res.status === 200 || res.status === 201) {
      const text = await res.text().catch(() => "");
      let json: { id?: unknown; status?: { privacyStatus?: unknown } } = {};
      try {
        json = JSON.parse(text) as typeof json;
      } catch {
        // fall through to the missing-id error below
      }
      if (typeof json.id !== "string" || !json.id) {
        throw new YouTubeError("YouTube finished the upload without returning a video id", "other", true);
      }
      return { done: true, videoId: json.id, privacy: asPrivacy(json.status?.privacyStatus) ?? "private" };
    }
    const body = await res.text().catch(() => "");
    throw toYouTubeError(res.status, body, true);
  }

  return {
    async startSession(meta: VideoMetadata, size: number, mimeType: string): Promise<string> {
      const res = await authFetch(UPLOAD_URL, (token) => ({
        method: "POST",
        headers: {
          Authorization: `Bearer ${token}`,
          "Content-Type": "application/json; charset=UTF-8",
          "X-Upload-Content-Length": String(size),
          "X-Upload-Content-Type": mimeType,
        },
        body: JSON.stringify({
          snippet: {
            title: meta.title,
            description: meta.description,
            tags: meta.tags,
            categoryId: "22",
          },
          status: {
            privacyStatus: meta.privacy,
            selfDeclaredMadeForKids: false,
            embeddable: true,
          },
        }),
      }));
      if (!res.ok) {
        const body = await res.text().catch(() => "");
        throw toYouTubeError(res.status, body);
      }
      const location = res.headers.get("location");
      await res.body?.cancel().catch(() => {});
      if (!location) {
        throw new YouTubeError("YouTube did not return an upload session URL", "other", true);
      }
      return new URL(location, UPLOAD_URL).toString();
    },

    async putChunk(sessionUrl: string, chunk: Uint8Array, offset: number, size: number): Promise<SessionProgress> {
      const last = offset + chunk.byteLength - 1;
      const res = await authFetch(sessionUrl, (token) => ({
        method: "PUT",
        headers: {
          Authorization: `Bearer ${token}`,
          "Content-Range": `bytes ${offset}-${last}/${size}`,
        },
        body: chunk as unknown as BodyInit,
      }));
      return handleSessionResponse(res);
    },

    async querySession(sessionUrl: string, size: number): Promise<SessionProgress> {
      const res = await authFetch(sessionUrl, (token) => ({
        method: "PUT",
        headers: {
          Authorization: `Bearer ${token}`,
          "Content-Range": `bytes */${size}`,
        },
        // An empty body so fetch sends Content-Length: 0 itself.
        body: new Uint8Array(0) as unknown as BodyInit,
      }));
      return handleSessionResponse(res);
    },

    async setThumbnail(videoId: string, jpeg: Uint8Array): Promise<void> {
      const url = `https://www.googleapis.com/upload/youtube/v3/thumbnails/set?videoId=${encodeURIComponent(videoId)}&uploadType=media`;
      const res = await authFetch(url, (token) => ({
        method: "POST",
        headers: {
          Authorization: `Bearer ${token}`,
          "Content-Type": "image/jpeg",
        },
        body: jpeg as unknown as BodyInit,
      }));
      if (!res.ok) {
        const body = await res.text().catch(() => "");
        throw toYouTubeError(res.status, body);
      }
      await res.body?.cancel().catch(() => {});
    },

    async getPrivacy(videoId: string): Promise<YouTubePrivacy | null> {
      const url = `${VIDEOS_URL}?part=status&id=${encodeURIComponent(videoId)}`;
      const res = await authFetch(url, (token) => ({
        method: "GET",
        headers: { Authorization: `Bearer ${token}` },
      }));
      if (res.status === 404 || res.status === 410) {
        await res.body?.cancel().catch(() => {});
        return null;
      }
      if (!res.ok) {
        const body = await res.text().catch(() => "");
        throw toYouTubeError(res.status, body);
      }
      const text = await res.text().catch(() => "");
      let json: { items?: Array<{ status?: { privacyStatus?: unknown } }> } = {};
      try {
        json = JSON.parse(text) as typeof json;
      } catch {
        // A garbled answer isn't "the video is gone": try again later.
        throw new YouTubeError("YouTube returned an unreadable video status", "other", true);
      }
      if (!json.items || json.items.length === 0) return null;
      const privacy = asPrivacy(json.items[0]?.status?.privacyStatus);
      if (!privacy) throw new YouTubeError("YouTube returned no privacy status for the video", "other", true);
      return privacy;
    },

    async setPrivacy(videoId: string, privacy: YouTubePrivacy): Promise<void> {
      const res = await authFetch(`${VIDEOS_URL}?part=status`, (token) => ({
        method: "PUT",
        headers: {
          Authorization: `Bearer ${token}`,
          "Content-Type": "application/json; charset=UTF-8",
        },
        body: JSON.stringify({
          id: videoId,
          status: {
            privacyStatus: privacy,
            selfDeclaredMadeForKids: false,
            embeddable: true,
          },
        }),
      }));
      if (!res.ok) {
        const body = await res.text().catch(() => "");
        throw toYouTubeError(res.status, body);
      }
      await res.body?.cancel().catch(() => {});
    },
  };
}
