/**
 * In-memory implementations of the YouTube pipeline seams (UploadStore,
 * VideoSource, YouTubeClient) for tests and the dry run. No network, no DB.
 */
import { isVideoName } from "./meta";
import {
  YouTubeError,
  type FolderVideo,
  type PipelineDeps,
  type SessionProgress,
  type SourceFileState,
  type UploadBooking,
  type UploadStore,
  type VideoMetadata,
  type VideoSource,
  type YouTubeClient,
  type YouTubePrivacy,
  type YouTubeUpload,
} from "./types";

export interface MemoryStore extends UploadStore {
  rows: Map<string, YouTubeUpload>;
  bookings: Map<string, UploadBooking>;
}

export interface MemoryStoreSeed {
  bookings?: UploadBooking[];
  rows?: YouTubeUpload[];
  sweepIds?: string[];
}

type RowSeed = Partial<YouTubeUpload> &
  Pick<
    YouTubeUpload,
    "id" | "bookingId" | "dropboxFileId" | "contentHash" | "fileName" | "sizeBytes"
  >;

function rowDefaults(row: RowSeed, now: Date): YouTubeUpload {
  return {
    status: "pending",
    requestedPrivacy: null,
    title: null,
    sessionUrl: null,
    sessionStartedAt: null,
    uploadedBytes: 0,
    youtubeVideoId: null,
    youtubeUrl: null,
    youtubePrivacy: null,
    thumbnailStatus: null,
    attempts: 0,
    errorKind: null,
    lastError: null,
    nextAttemptAt: null,
    leaseUntil: null,
    manual: false,
    createdAt: now,
    updatedAt: now,
    uploadedAt: null,
    privacyCheckedAt: null,
    ...row,
  };
}

export function createMemoryStore(seed?: MemoryStoreSeed): MemoryStore {
  const rows = new Map<string, YouTubeUpload>();
  const bookings = new Map<string, UploadBooking>();
  const sweepIds = seed?.sweepIds;
  let idSeq = 0;
  const baseTime = Date.now();

  for (const booking of seed?.bookings ?? []) {
    bookings.set(booking.id, booking);
  }
  for (const [index, seedRow] of (seed?.rows ?? []).entries()) {
    const id = seedRow.id || `seed_row_${++idSeq}`;
    rows.set(id, rowDefaults({ ...seedRow, id }, new Date(baseTime + index)));
  }

  const store: MemoryStore = {
    rows,
    bookings,

    async listForBooking(bookingId) {
      return [...rows.values()]
        .filter((row) => row.bookingId === bookingId)
        .sort((a, b) => a.createdAt.getTime() - b.createdAt.getTime())
        .map((row) => ({ ...row }));
    },

    async insertPending(input) {
      for (const row of rows.values()) {
        if (
          row.bookingId === input.bookingId &&
          row.dropboxFileId === input.dropboxFileId &&
          row.contentHash === input.contentHash
        ) {
          return null;
        }
      }
      const now = new Date();
      const id = `row_${++idSeq}`;
      const row: YouTubeUpload = rowDefaults(
        {
          id,
          bookingId: input.bookingId,
          dropboxFileId: input.dropboxFileId,
          contentHash: input.contentHash,
          fileName: input.fileName,
          sizeBytes: input.sizeBytes,
          nextAttemptAt: input.nextAttemptAt,
        },
        now,
      );
      rows.set(id, row);
      return { ...row };
    },

    async claimDue(now, leaseUntil, limit) {
      const due = [...rows.values()]
        .filter(
          (row) =>
            (row.status === "pending" || row.status === "uploading") &&
            (row.nextAttemptAt == null || row.nextAttemptAt.getTime() <= now.getTime()) &&
            (row.leaseUntil == null || row.leaseUntil.getTime() < now.getTime()),
        )
        .sort((a, b) => a.createdAt.getTime() - b.createdAt.getTime())
        .slice(0, limit);

      const claimed: YouTubeUpload[] = [];
      for (const row of due) {
        const updated: YouTubeUpload = {
          ...row,
          leaseUntil: new Date(leaseUntil.getTime()),
          updatedAt: new Date(now.getTime()),
        };
        rows.set(row.id, updated);
        claimed.push({ ...updated });
      }
      return claimed;
    },

    async update(id, patch) {
      const existing = rows.get(id);
      if (!existing) throw new Error(`No such upload: ${id}`);
      const updated: YouTubeUpload = {
        ...existing,
        ...patch,
        id: existing.id,
        bookingId: existing.bookingId,
        updatedAt: new Date(),
      };
      rows.set(id, updated);
      return { ...updated };
    },

    async get(id) {
      const row = rows.get(id);
      return row ? { ...row } : null;
    },

    async privacyMismatches(checkedBefore, limit) {
      return [...rows.values()]
        .filter(
          (row) =>
            row.status === "uploaded" &&
            Boolean(row.youtubeVideoId) &&
            !row.manual &&
            row.requestedPrivacy != null &&
            row.youtubePrivacy !== row.requestedPrivacy &&
            row.errorKind !== "missing" &&
            (row.privacyCheckedAt == null || row.privacyCheckedAt.getTime() < checkedBefore.getTime()),
        )
        .sort((a, b) => a.createdAt.getTime() - b.createdAt.getTime())
        .slice(0, limit)
        .map((row) => ({ ...row }));
    },

    async booking(bookingId) {
      return bookings.get(bookingId) ?? null;
    },

    async sweepBookingIds() {
      if (sweepIds) return [...sweepIds];
      return [...bookings.keys()];
    },
  };

  return store;
}

export interface FakeSourceFile extends FolderVideo {
  bytes?: Uint8Array;
}

export interface FakeVideoSource extends VideoSource {
  reads: number;
  readCount: number;
  readRanges: { fileId: string; start: number; end: number }[];
  remove(id: string): boolean;
  replace(
    id: string,
    patch: { name?: string; contentHash?: string; size?: number; serverModified?: string },
  ): void;
}

function hashSeed(value: string): number {
  let hash = 2166136261;
  for (let i = 0; i < value.length; i++) {
    hash ^= value.charCodeAt(i);
    hash = Math.imul(hash, 16777619);
  }
  return hash >>> 0 || 1;
}

function deterministicBytes(size: number, seed: number): Uint8Array {
  const blockSize = Math.min(size, 4096);
  const block = new Uint8Array(blockSize);
  let state = seed;
  for (let i = 0; i < blockSize; i++) {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    block[i] = state >>> 24;
  }
  const out = new Uint8Array(size);
  for (let offset = 0; offset < size; offset += blockSize) {
    const length = Math.min(blockSize, size - offset);
    out.set(block.subarray(0, length), offset);
  }
  return out;
}

function makeBytes(size: number, contentHash: string, provided?: Uint8Array): Uint8Array {
  if (provided && provided.length === size) return provided;
  const out = deterministicBytes(size, hashSeed(contentHash));
  if (provided) out.set(provided.subarray(0, Math.min(provided.length, size)), 0);
  return out;
}

interface FakeFile {
  folder: string;
  id: string;
  name: string;
  size: number;
  contentHash: string;
  serverModified: string;
  bytes: Uint8Array;
}

export function createFakeSource(files: Record<string, FakeSourceFile[]>): FakeVideoSource {
  const byId = new Map<string, FakeFile>();
  const folders = new Map<string, FakeFile[]>();

  for (const [folder, entries] of Object.entries(files)) {
    const list: FakeFile[] = [];
    for (const entry of entries) {
      const file: FakeFile = {
        folder,
        id: entry.id,
        name: entry.name,
        size: entry.size,
        contentHash: entry.contentHash,
        serverModified: entry.serverModified,
        bytes: makeBytes(entry.size, entry.contentHash, entry.bytes),
      };
      list.push(file);
      byId.set(file.id, file);
    }
    folders.set(folder, list);
  }

  const source: FakeVideoSource = {
    reads: 0,
    readCount: 0,
    readRanges: [],

    async listFolderVideos(sharedFolderLink) {
      return (folders.get(sharedFolderLink) ?? [])
        .filter((file) => isVideoName(file.name))
        .map((file) => ({
          id: file.id,
          name: file.name,
          size: file.size,
          contentHash: file.contentHash,
          serverModified: file.serverModified,
        }));
    },

    async stat(fileId): Promise<SourceFileState> {
      const file = byId.get(fileId);
      if (!file) return { exists: false };
      return {
        exists: true,
        name: file.name,
        size: file.size,
        contentHash: file.contentHash,
        serverModified: file.serverModified,
      };
    },

    async readRange(fileId, start, end) {
      const file = byId.get(fileId);
      if (!file) throw new Error(`Fake source: no file ${fileId}`);
      source.reads++;
      source.readCount = source.reads;
      source.readRanges.push({ fileId, start, end });
      if (start < 0 || end < start || end > file.bytes.length) {
        throw new RangeError(`Fake source: invalid range ${start}-${end} for ${file.id}`);
      }
      return file.bytes.slice(start, end);
    },

    async heroImage() {
      return new Uint8Array([0xff, 0xd8, 0xff, 0xd9]);
    },

    remove(id) {
      const file = byId.get(id);
      if (!file) return false;
      byId.delete(id);
      const folder = folders.get(file.folder);
      if (folder) {
        const index = folder.findIndex((entry) => entry.id === id);
        if (index >= 0) folder.splice(index, 1);
      }
      return true;
    },

    replace(id, patch) {
      const file = byId.get(id);
      if (!file) throw new Error(`Fake source: no file ${id}`);
      const nextName = patch.name ?? file.name;
      const nextHash = patch.contentHash ?? file.contentHash;
      const nextSize = patch.size ?? file.size;
      const nextModified = patch.serverModified ?? file.serverModified;
      const contentChanged = nextHash !== file.contentHash || nextSize !== file.size;
      file.name = nextName;
      file.contentHash = nextHash;
      file.size = nextSize;
      file.serverModified = nextModified;
      if (contentChanged) {
        file.bytes = deterministicBytes(nextSize, hashSeed(nextHash));
      }
    },
  };

  return source;
}

export type FakeYouTubeCall =
  | "startSession"
  | "putChunk"
  | "querySession"
  | "setThumbnail"
  | "getPrivacy"
  | "setPrivacy";

export interface FakeYouTubeFailAt {
  call?: FakeYouTubeCall;
  n?: number;
  every?: boolean;
  error?: Error;
}

export interface FakeYouTubeOptions {
  /** Throw on the Nth call (default putChunk). A number is shorthand for the Nth putChunk. */
  failAt?: number | FakeYouTubeFailAt;
  /** Make the first (or Nth) startSession fail with a quota YouTubeError. */
  quotaOnStart?: boolean | number;
  /** Make the first (or Nth) querySession fail with sessionLost. */
  sessionLostOnQuery?: boolean | number;
  /** What YouTube reports back as the video's privacy. Default: the requested privacy. */
  privacyResult?: YouTubePrivacy;
  /** setThumbnail throws this. */
  thumbnailError?: Error;
  /** setPrivacy throws this (privacy can't be fixed). */
  setPrivacyError?: Error;
  /** Privacy changes are refused as rejected (privacy can't be fixed). */
  privacyImmutable?: boolean;
  /** getPrivacy throws this. */
  getPrivacyError?: Error;
}

interface FakeSession {
  url: string;
  meta: VideoMetadata;
  size: number;
  mimeType: string;
  bytes: Uint8Array;
  received: number;
  done: boolean;
  videoId: string | null;
  privacy: YouTubePrivacy | null;
}

export interface FakeYouTube extends YouTubeClient {
  inserted: number;
  starts: number;
  chunks: number;
  queries: number;
  videoPrivacy: Map<string, YouTubePrivacy | null>;
  videos: Map<string, { meta: VideoMetadata; size: number; mimeType: string; bytes: Uint8Array }>;
  thumbnails: Map<string, Uint8Array>;
  sessions: Map<string, FakeSession>;
  deleteVideo(videoId: string): void;
}

export function createFakeYouTube(opts: FakeYouTubeOptions = {}): FakeYouTube {
  const sessions = new Map<string, FakeSession>();
  const videoPrivacy = new Map<string, YouTubePrivacy | null>();
  const videos = new Map<
    string,
    { meta: VideoMetadata; size: number; mimeType: string; bytes: Uint8Array }
  >();
  const thumbnails = new Map<string, Uint8Array>();
  let sessionSeq = 0;
  let thumbnailCalls = 0;
  let getPrivacyCalls = 0;
  let setPrivacyCalls = 0;

  const failFor = (call: FakeYouTubeCall, ordinal: number): Error | null => {
    const failAt = opts.failAt;
    if (failAt == null) return null;
    if (typeof failAt === "number") {
      return call === "putChunk" && ordinal === failAt
        ? new YouTubeError("Injected putChunk failure", "other", true)
        : null;
    }
    if ((failAt.call ?? "putChunk") !== call) return null;
    const target = failAt.n ?? 1;
    const matches = failAt.every ? ordinal >= target : ordinal === target;
    if (!matches) return null;
    return failAt.error ?? new YouTubeError("Injected failure", "other", true);
  };

  const api: FakeYouTube = {
    inserted: 0,
    starts: 0,
    chunks: 0,
    queries: 0,
    videoPrivacy,
    videos,
    thumbnails,
    sessions,

    async startSession(meta, size, mimeType) {
      api.starts++;
      const quotaTarget =
        opts.quotaOnStart === true
          ? 1
          : typeof opts.quotaOnStart === "number"
            ? opts.quotaOnStart
            : 0;
      if (api.starts === quotaTarget) {
        throw new YouTubeError(
          "YouTube upload quota exceeded; try again after midnight Pacific",
          "quota",
          true,
        );
      }
      const injected = failFor("startSession", api.starts);
      if (injected) throw injected;

      sessionSeq++;
      const url = `fake-session-${sessionSeq}`;
      sessions.set(url, {
        url,
        meta,
        size,
        mimeType,
        bytes: new Uint8Array(size),
        received: 0,
        done: false,
        videoId: null,
        privacy: null,
      });
      return url;
    },

    async putChunk(sessionUrl, chunk, offset, size): Promise<SessionProgress> {
      api.chunks++;
      const injected = failFor("putChunk", api.chunks);
      if (injected) throw injected;

      const session = sessions.get(sessionUrl);
      if (!session) {
        throw new YouTubeError("Upload session not found", "other", true, true);
      }
      if (size !== session.size) {
        throw new Error(`Fake YouTube: size mismatch ${size} !== ${session.size}`);
      }
      if (offset !== session.received) {
        if (offset > session.received) {
          throw new Error(
            `Fake YouTube: gap in chunk upload (expected offset ${session.received}, got ${offset})`,
          );
        }
        throw new Error(
          `Fake YouTube: overlap in chunk upload (expected offset ${session.received}, got ${offset})`,
        );
      }
      if (offset + chunk.length > session.size) {
        throw new Error("Fake YouTube: chunk runs past the end of the file");
      }
      session.bytes.set(chunk, offset);
      session.received = offset + chunk.length;

      if (session.received >= session.size) {
        api.inserted++;
        const videoId = `fake_${api.inserted}`;
        const privacy = opts.privacyResult ?? session.meta.privacy;
        session.done = true;
        session.videoId = videoId;
        session.privacy = privacy;
        videoPrivacy.set(videoId, privacy);
        videos.set(videoId, {
          meta: session.meta,
          size: session.size,
          mimeType: session.mimeType,
          bytes: session.bytes,
        });
        return { done: true, videoId, privacy };
      }
      return { done: false, received: session.received };
    },

    async querySession(sessionUrl, size): Promise<SessionProgress> {
      api.queries++;
      const lostTarget =
        opts.sessionLostOnQuery === true
          ? 1
          : typeof opts.sessionLostOnQuery === "number"
            ? opts.sessionLostOnQuery
            : 0;
      if (api.queries === lostTarget) {
        throw new YouTubeError("Upload session expired", "other", true, true);
      }
      const injected = failFor("querySession", api.queries);
      if (injected) throw injected;

      const session = sessions.get(sessionUrl);
      if (!session) {
        throw new YouTubeError("Upload session not found", "other", true, true);
      }
      if (size !== session.size) {
        throw new Error(`Fake YouTube: size mismatch ${size} !== ${session.size}`);
      }
      if (session.done && session.videoId && session.privacy) {
        return { done: true, videoId: session.videoId, privacy: session.privacy };
      }
      return { done: false, received: session.received };
    },

    async setThumbnail(videoId, jpeg) {
      thumbnailCalls++;
      const injected = failFor("setThumbnail", thumbnailCalls);
      if (injected) throw injected;
      if (opts.thumbnailError) throw opts.thumbnailError;
      thumbnails.set(videoId, jpeg);
    },

    async getPrivacy(videoId) {
      getPrivacyCalls++;
      const injected = failFor("getPrivacy", getPrivacyCalls);
      if (injected) throw injected;
      if (opts.getPrivacyError) throw opts.getPrivacyError;
      if (!videoPrivacy.has(videoId)) return null;
      return videoPrivacy.get(videoId) ?? null;
    },

    async setPrivacy(videoId, privacy) {
      setPrivacyCalls++;
      const injected = failFor("setPrivacy", setPrivacyCalls);
      if (injected) throw injected;
      if (opts.setPrivacyError) throw opts.setPrivacyError;
      if (opts.privacyImmutable) {
        throw new YouTubeError("Privacy change refused", "rejected", false);
      }
      if (!videoPrivacy.has(videoId) || videoPrivacy.get(videoId) === null) {
        throw new YouTubeError("The video was not found", "missing", false);
      }
      videoPrivacy.set(videoId, privacy);
    },

    deleteVideo(videoId) {
      videoPrivacy.set(videoId, null);
    },
  };

  return api;
}

/** Convenience wiring for tests and dry runs. */
export function createFakeDeps(opts: {
  store: MemoryStore;
  source: VideoSource;
  youtube?: YouTubeClient;
  privacy?: YouTubePrivacy | (() => Promise<YouTubePrivacy>);
  now?: () => Date;
  chunkBytes?: number;
}): PipelineDeps {
  const privacy = opts.privacy ?? "unlisted";
  return {
    store: opts.store,
    source: opts.source,
    youtube: opts.youtube ?? createFakeYouTube(),
    privacy: typeof privacy === "function" ? privacy : async () => privacy,
    now: opts.now,
    chunkBytes: opts.chunkBytes,
  };
}
