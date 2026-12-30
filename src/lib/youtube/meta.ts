/**
 * Pure helpers for YouTube auto-upload: labels, titles, descriptions, ids,
 * quota reset and visibility. No DB, no Dropbox, no network.
 */
import type { UploadBooking, VideoMetadata, YouTubePrivacy, YouTubeUpload } from "./types";

export const VIDEO_NAME_RE = /\.(mp4|mov|m4v|webm)$/i;

export function isVideoName(name: string): boolean {
  return VIDEO_NAME_RE.test(name);
}

export function mimeTypeFor(name: string): string {
  if (/\.(mp4|m4v)$/i.test(name)) return "video/mp4";
  if (/\.mov$/i.test(name)) return "video/quicktime";
  if (/\.webm$/i.test(name)) return "video/webm";
  return "application/octet-stream";
}

/** "Social Video" when the name has social|reel|short|vertical|story (case-insens.), "Drone Video" for drone|aerial, else "Video Tour". */
export function videoLabel(fileName: string): string {
  if (/social|reel|short|vertical|story/i.test(fileName)) return "Social Video";
  if (/drone|aerial/i.test(fileName)) return "Drone Video";
  return "Video Tour";
}

function cleanText(value: string): string {
  return value.replace(/[<>]/g, "").replace(/\s+/g, " ").trim();
}

function placeParts(booking: Pick<UploadBooking, "address" | "city" | "state">): string[] {
  return [booking.address, booking.city, booking.state]
    .map((part) => (part == null ? "" : cleanText(part)))
    .filter((part) => part.length > 0);
}

function compareNames(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

export function buildTitle(
  booking: Pick<UploadBooking, "address" | "city" | "state">,
  fileName: string,
  siblings: string[],
): string {
  const address = placeParts(booking).join(", ");
  const label = videoLabel(fileName);

  const sameLabel = Array.from(new Set([...siblings, fileName]))
    .filter((name) => videoLabel(name) === label)
    .sort(compareNames);
  const index = sameLabel.indexOf(fileName);
  const numberedLabel = sameLabel.length > 1 && index > 0 ? `${label} ${index + 1}` : label;

  if (!address) return cleanText(numberedLabel).slice(0, 100);

  const suffix = ` | ${numberedLabel}`;
  const full = `${address}${suffix}`;
  if (full.length <= 100) return cleanText(full);

  // Trim the address to fit, never the label.
  const available = 100 - suffix.length;
  const trimmedAddress = available > 0 ? address.slice(0, available).replace(/[\s,]+$/, "") : "";
  return cleanText(trimmedAddress ? `${trimmedAddress}${suffix}` : numberedLabel).slice(0, 100);
}

function truncateToBytes(value: string, maxBytes: number): string {
  const encoder = new TextEncoder();
  if (encoder.encode(value).length <= maxBytes) return value;
  let out = value;
  while (out.length > 0 && encoder.encode(out).length > maxBytes) out = out.slice(0, -1);
  return out;
}

export function buildDescription(
  booking: Pick<UploadBooking, "address" | "city" | "state" | "jobDate">,
  fileName: string,
): string {
  const label = videoLabel(fileName);
  const place = placeParts(booking).join(", ");
  const firstLine = place ? `${label} of ${place}.` : `${label}.`;

  let filmed: string;
  if (booking.jobDate) {
    const monthYear = new Intl.DateTimeFormat("en-US", {
      timeZone: "America/Los_Angeles",
      month: "long",
      year: "numeric",
    }).format(booking.jobDate);
    filmed = `Filmed ${monthYear} by Hahn Media, real estate photo and video.`;
  } else {
    filmed = "Filmed by Hahn Media, real estate photo and video.";
  }

  const description = `${firstLine}\n\n${filmed}\nhttps://lukashahn.media`;
  return truncateToBytes(description.replace(/[<>]/g, ""), 4999);
}

export function buildMetadata(
  booking: UploadBooking,
  fileName: string,
  siblings: string[],
  privacy: YouTubePrivacy,
): VideoMetadata {
  const city = booking.city ? cleanText(booking.city) : "";
  const tags = ["real estate"];
  if (city) tags.push(`${city} real estate`);
  tags.push("home tour", "Hahn Media");
  return {
    title: buildTitle(booking, fileName, siblings),
    description: buildDescription(booking, fileName),
    privacy,
    tags,
  };
}

/** Accepts a bare 11-char id, youtu.be/<id>, youtube.com/watch?v=<id>, /shorts/<id>, /embed/<id>, /live/<id>; returns the id or null. */
export function parseYouTubeId(input: string): string | null {
  const raw = input.trim();
  if (!raw) return null;

  const valid = (id: string | null | undefined): string | null =>
    id && /^[A-Za-z0-9_-]{11}$/.test(id) ? id : null;

  if (/^[A-Za-z0-9_-]{11}$/.test(raw)) return raw;

  let url: URL;
  try {
    url = new URL(/^[a-z][a-z0-9+.-]*:\/\//i.test(raw) ? raw : `https://${raw}`);
  } catch {
    return null;
  }

  const host = url.hostname.toLowerCase().replace(/^www\./, "");
  if (host === "youtu.be") {
    const parts = url.pathname.split("/").filter(Boolean);
    return valid(parts[0]);
  }
  if (
    host === "youtube.com" ||
    host === "m.youtube.com" ||
    host === "music.youtube.com" ||
    host === "youtube-nocookie.com"
  ) {
    if (url.pathname === "/watch" || url.pathname === "/watch/") {
      return valid(url.searchParams.get("v"));
    }
    const match = url.pathname.match(/^\/(shorts|embed|live)\/([^/]+)/);
    if (match) return valid(match[2]);
  }
  return null;
}

export function youtubeUrl(videoId: string): string {
  return `https://youtu.be/${videoId}`;
}

const LA_TZ = "America/Los_Angeles";

const laPartsFormatter = new Intl.DateTimeFormat("en-US", {
  timeZone: LA_TZ,
  year: "numeric",
  month: "2-digit",
  day: "2-digit",
  hour: "2-digit",
  minute: "2-digit",
  second: "2-digit",
  hourCycle: "h23",
});

interface WallClock {
  year: number;
  month: number;
  day: number;
  hour: number;
  minute: number;
  second: number;
}

function pacificParts(instantMs: number): WallClock {
  const values: Record<string, string> = {};
  for (const part of laPartsFormatter.formatToParts(new Date(instantMs))) {
    if (part.type !== "literal") values[part.type] = part.value;
  }
  const hour = Number(values.hour) % 24;
  return {
    year: Number(values.year),
    month: Number(values.month),
    day: Number(values.day),
    hour,
    minute: Number(values.minute),
    second: Number(values.second),
  };
}

function pacificOffsetMs(instantMs: number): number {
  const p = pacificParts(instantMs);
  const wallAsUtc = Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, p.second);
  return wallAsUtc - instantMs;
}

function pacificWallTimeToUtcMs(
  year: number,
  month: number,
  day: number,
  hour: number,
  minute: number,
  second: number,
): number {
  const wallAsUtc = Date.UTC(year, month - 1, day, hour, minute, second);
  const offset1 = pacificOffsetMs(wallAsUtc);
  let instant = wallAsUtc - offset1;
  const offset2 = pacificOffsetMs(instant);
  if (offset2 !== offset1) instant = wallAsUtc - offset2;
  return instant;
}

/** The next 00:05 America/Los_Angeles after `now` (YouTube quota resets at midnight Pacific). DST-correct. */
export function nextQuotaReset(now: Date): Date {
  const local = pacificParts(now.getTime());
  const beforeReset = local.hour === 0 && local.minute < 5;
  const dayDate = new Date(Date.UTC(local.year, local.month - 1, local.day + (beforeReset ? 0 : 1)));
  const instant = pacificWallTimeToUtcMs(
    dayDate.getUTCFullYear(),
    dayDate.getUTCMonth() + 1,
    dayDate.getUTCDate(),
    0,
    5,
    0,
  );
  return new Date(instant);
}

/** Agents see the link only when: status uploaded AND youtubeVideoId set AND (manual OR youtubePrivacy is "unlisted" or "public"). */
export function isLinkVisibleToAgent(
  row: Pick<YouTubeUpload, "status" | "youtubeVideoId" | "youtubePrivacy" | "manual">,
): boolean {
  return (
    row.status === "uploaded" &&
    Boolean(row.youtubeVideoId) &&
    (row.manual || row.youtubePrivacy === "unlisted" || row.youtubePrivacy === "public")
  );
}

export const MAX_YOUTUBE_BYTES = 256 * 1024 ** 3;
export const SETTLE_MS = 5 * 60 * 1000;
export const MAX_ATTEMPTS = 5;
export const DEFAULT_CHUNK_BYTES = 8 * 1024 * 1024;
