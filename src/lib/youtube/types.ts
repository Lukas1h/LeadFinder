/**
 * YouTube auto-upload: the seams between the pipeline (pipeline.ts) and the
 * outside world, so the same pipeline runs against Dropbox + YouTube in
 * production and against in-memory fakes (fakes.ts) in tests and dry runs.
 * See the "YouTube auto-upload" part of docs/AGENT-GUIDE.md.
 */
import type { YouTubeErrorKind, YouTubePrivacy, YouTubeUpload, YouTubeUploadStatus } from "@/db/schema";

export type { YouTubeErrorKind, YouTubePrivacy, YouTubeUpload, YouTubeUploadStatus };

/** A video file in a booking's delivered gallery folder, as Dropbox lists it. */
export interface FolderVideo {
  /** Dropbox file id, "id:…". */
  id: string;
  name: string;
  size: number;
  contentHash: string;
  /** ISO time Dropbox last saved this version. */
  serverModified: string;
}

/** The current state of one file, looked up by id right before uploading. */
export type SourceFileState =
  | { exists: true; name: string; size: number; contentHash: string; serverModified: string }
  | { exists: false };

/** Where video bytes come from (Dropbox in production). */
export interface VideoSource {
  /** The video files directly in a gallery folder (no subfolders). */
  listFolderVideos(sharedFolderLink: string): Promise<FolderVideo[]>;
  stat(fileId: string): Promise<SourceFileState>;
  /** Bytes [start, end) of the file (end exclusive). */
  readRange(fileId: string, start: number, end: number): Promise<Uint8Array>;
  /** A JPEG for the video's thumbnail (the listing hero photo), or null. */
  heroImage(booking: UploadBooking): Promise<Uint8Array | null>;
}

export interface VideoMetadata {
  title: string;
  description: string;
  privacy: YouTubePrivacy;
  tags: string[];
}

/** What a resumable session says after a chunk or a status query. */
export type SessionProgress =
  /** Still open; YouTube holds bytes [0, received). */
  | { done: false; received: number }
  /** Finished: the video exists. `privacy` is what YouTube actually set. */
  | { done: true; videoId: string; privacy: YouTubePrivacy };

/** Thrown by a YouTubeClient for anything that isn't success. */
export class YouTubeError extends Error {
  constructor(
    message: string,
    readonly kind: YouTubeErrorKind,
    /** Worth trying again automatically (network, 5xx, quota after reset). */
    readonly retryable: boolean,
    /** The resumable session is gone (404/410): start a new one. */
    readonly sessionLost = false,
  ) {
    super(message);
    this.name = "YouTubeError";
  }
}

/** The YouTube Data API v3 calls the pipeline needs. */
export interface YouTubeClient {
  /** videos.insert, uploadType=resumable: opens a session, returns its URL. */
  startSession(meta: VideoMetadata, size: number, mimeType: string): Promise<string>;
  /** PUT bytes [offset, offset + chunk.length) of `size` into the session. */
  putChunk(sessionUrl: string, chunk: Uint8Array, offset: number, size: number): Promise<SessionProgress>;
  /** Asks a session how far it got ("Content-Range: bytes * / size"). */
  querySession(sessionUrl: string, size: number): Promise<SessionProgress>;
  setThumbnail(videoId: string, jpeg: Uint8Array): Promise<void>;
  /** videos.list part=status: null when the video no longer exists. */
  getPrivacy(videoId: string): Promise<YouTubePrivacy | null>;
  /** videos.update part=status. */
  setPrivacy(videoId: string, privacy: YouTubePrivacy): Promise<void>;
}

/** The booking facts uploads need (titles, thumbnails, detection). */
export interface UploadBooking {
  id: string;
  /** The listing's street address, else the booking's own. */
  address: string;
  city: string | null;
  state: string | null;
  jobDate: Date | null;
  dropboxFolderLink: string;
  galleryToken: string;
  /** Delivered photo names in gallery order; the hero is highlightPhotos[0] else the first. */
  highlightPhotos: string[] | null;
}

/** Persistence for youtube_uploads (Drizzle in production, a Map in tests). */
export interface UploadStore {
  listForBooking(bookingId: string): Promise<YouTubeUpload[]>;
  insertPending(row: {
    bookingId: string;
    dropboxFileId: string;
    contentHash: string;
    fileName: string;
    sizeBytes: number;
    nextAttemptAt: Date | null;
  }): Promise<YouTubeUpload | null>;
  /**
   * Claims up to `limit` rows that are pending/uploading, due
   * (next_attempt_at null or past) and not leased, setting lease_until.
   */
  claimDue(now: Date, leaseUntil: Date, limit: number): Promise<YouTubeUpload[]>;
  /** Patches a row (always bumps updated_at). */
  update(id: string, patch: Partial<YouTubeUpload>): Promise<YouTubeUpload>;
  get(id: string): Promise<YouTubeUpload | null>;
  /** Uploaded rows whose reported privacy differs from requested, last checked before `checkedBefore`. */
  privacyMismatches(checkedBefore: Date, limit: number): Promise<YouTubeUpload[]>;
  /** The booking facts for one booking (null when it has no delivered gallery). */
  booking(bookingId: string): Promise<UploadBooking | null>;
  /**
   * Bookings the scheduled sweep checks for new videos: a delivered gallery
   * (gallery_token + dropbox_folder_link) whose invoice_sent_at is on/after
   * `since` and within the last 60 days of `now`.
   */
  sweepBookingIds(since: Date, now: Date): Promise<string[]>;
}

export interface PipelineDeps {
  store: UploadStore;
  source: VideoSource;
  youtube: YouTubeClient;
  /** Privacy for new uploads (app_settings.youtube_privacy). */
  privacy: () => Promise<YouTubePrivacy>;
  now?: () => Date;
  /** Upload chunk size; a multiple of 256 KiB. Default 8 MiB. */
  chunkBytes?: number;
}
