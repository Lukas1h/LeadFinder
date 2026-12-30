/**
 * YouTube auto-upload pipeline: detection, resumable upload, privacy checks
 * and manual actions. Everything external goes through PipelineDeps, so the
 * same code runs against Dropbox + Google in production and fakes in tests.
 */
import {
  MAX_ATTEMPTS,
  MAX_YOUTUBE_BYTES,
  DEFAULT_CHUNK_BYTES,
  SETTLE_MS,
  buildMetadata,
  mimeTypeFor,
  nextQuotaReset,
  parseYouTubeId,
  youtubeUrl,
} from "./meta";
import {
  YouTubeError,
  type FolderVideo,
  type PipelineDeps,
  type SessionProgress,
  type UploadBooking,
  type YouTubePrivacy,
  type YouTubeUpload,
} from "./types";

const PRIVACY_RECHECK_MS = 6 * 60 * 60 * 1000;

export interface DetectResult {
  bookingId: string;
  videos: FolderVideo[];
  added: YouTubeUpload[];
  superseded: string[]; /* row ids marked ignored */
}

function nowOf(deps: { now?: () => Date }): Date {
  return deps.now ? deps.now() : new Date();
}

function isYouTubeError(error: unknown): error is YouTubeError {
  if (error instanceof YouTubeError) return true;
  if (!(error instanceof Error) || error.name !== "YouTubeError") return false;
  const candidate = error as unknown as { kind?: unknown; retryable?: unknown };
  return typeof candidate.kind === "string" && typeof candidate.retryable === "boolean";
}

function mismatchMessage(actual: YouTubePrivacy, requested: YouTubePrivacy): string {
  return `YouTube set this video to ${actual}; asked for ${requested}. An unaudited API project keeps uploads private — see the YouTube setup in docs/AGENT-GUIDE.md.`;
}

export async function detectBookingVideos(
  deps: PipelineDeps,
  bookingId: string,
): Promise<DetectResult> {
  const { store } = deps;
  const booking = await store.booking(bookingId);
  if (!booking) {
    return { bookingId, videos: [], added: [], superseded: [] };
  }

  const videos = await deps.source.listFolderVideos(booking.dropboxFolderLink);
  const rows = await store.listForBooking(bookingId);
  const now = nowOf(deps);
  const added: YouTubeUpload[] = [];
  const superseded: string[] = [];

  for (const video of videos) {
    const existing = rows.filter((row) => row.dropboxFileId === video.id);
    if (existing.some((row) => row.contentHash === video.contentHash)) continue;

    for (const old of existing) {
      if (
        !old.youtubeVideoId &&
        (old.status === "pending" || old.status === "failed" || old.status === "uploading")
      ) {
        const updated = await store.update(old.id, {
          status: "ignored",
          lastError: "Replaced by a newer export before it uploaded",
          sessionUrl: null,
          leaseUntil: null,
        });
        const rowIndex = rows.findIndex((r) => r.id === old.id);
        if (rowIndex >= 0) rows[rowIndex] = updated;
        superseded.push(old.id);
      }
    }

    const modifiedMs = Date.parse(video.serverModified);
    const settleAt = modifiedMs + SETTLE_MS;
    const nextAttemptAt = Number.isFinite(settleAt) && settleAt > now.getTime() ? new Date(settleAt) : null;

    const inserted = await store.insertPending({
      bookingId,
      dropboxFileId: video.id,
      contentHash: video.contentHash,
      fileName: video.name,
      sizeBytes: video.size,
      nextAttemptAt,
    });
    if (inserted) {
      added.push(inserted);
      rows.push(inserted);
    }
  }

  return { bookingId, videos, added, superseded };
}

export interface UploadOutcome {
  id: string;
  result: "uploaded" | "partial" | "deferred" | "failed" | "retrying" | "ignored";
  detail?: string;
}

type DoneProgress = Extract<SessionProgress, { done: true }>;

async function applyThumbnail(
  deps: PipelineDeps,
  row: YouTubeUpload,
  booking: UploadBooking | null,
): Promise<YouTubeUpload> {
  const { store } = deps;
  try {
    if (!booking || !row.youtubeVideoId) {
      return await store.update(row.id, { thumbnailStatus: "skipped" });
    }
    let jpeg: Uint8Array | null = null;
    try {
      jpeg = await deps.source.heroImage(booking);
    } catch {
      return await store.update(row.id, { thumbnailStatus: "failed" });
    }
    if (!jpeg) {
      return await store.update(row.id, { thumbnailStatus: "skipped" });
    }
    try {
      await deps.youtube.setThumbnail(row.youtubeVideoId, jpeg);
      return await store.update(row.id, { thumbnailStatus: "set" });
    } catch {
      return await store.update(row.id, { thumbnailStatus: "failed" });
    }
  } catch {
    // A thumbnail problem must never fail the upload.
    return row;
  }
}

async function handleUploadError(
  deps: PipelineDeps,
  row: YouTubeUpload,
  error: unknown,
): Promise<UploadOutcome> {
  const { store } = deps;
  const now = nowOf(deps);

  let kind: YouTubeUpload["errorKind"] = "other";
  let message = error instanceof Error ? error.message : String(error);
  let retryable = true;
  if (isYouTubeError(error)) {
    kind = error.kind;
    message = error.message;
    retryable = error.retryable;
  }

  if (kind === "quota") {
    await store.update(row.id, {
      nextAttemptAt: nextQuotaReset(now),
      errorKind: "quota",
      lastError: message,
    });
    return { id: row.id, result: "retrying", detail: message };
  }

  if (!retryable) {
    await store.update(row.id, {
      status: "failed",
      errorKind: kind,
      lastError: message,
    });
    return { id: row.id, result: "failed", detail: message };
  }

  const attempts = row.attempts + 1;
  if (attempts >= MAX_ATTEMPTS) {
    await store.update(row.id, {
      status: "failed",
      attempts,
      errorKind: kind,
      lastError: message,
    });
    return { id: row.id, result: "failed", detail: message };
  }

  await store.update(row.id, {
    attempts,
    nextAttemptAt: new Date(now.getTime() + 2 ** attempts * 60_000),
    errorKind: kind,
    lastError: message,
  });
  return { id: row.id, result: "retrying", detail: message };
}

export async function processUpload(
  deps: PipelineDeps,
  row: YouTubeUpload,
  deadline: number,
): Promise<UploadOutcome> {
  const { store } = deps;
  const now = () => nowOf(deps);
  let current = row;

  try {
    // 1. Already on YouTube: never upload again, only finish metadata/thumbnail.
    if (current.youtubeVideoId) {
      if (current.status !== "uploaded") {
        current = await store.update(current.id, {
          status: "uploaded",
          sessionUrl: null,
          errorKind: null,
          lastError: null,
        });
      }
      if (current.thumbnailStatus == null) {
        const booking = await store.booking(current.bookingId);
        current = await applyThumbnail(deps, current, booking);
      }
      return { id: current.id, result: "uploaded" };
    }

    let finalProgress: DoneProgress | null = null;
    let booking: UploadBooking | null = null;
    let requestedPrivacy: YouTubePrivacy | null = current.requestedPrivacy;
    let size = current.sizeBytes;
    let fileName = current.fileName;

    try {
      // 2. The file must still exist in Dropbox.
      const stat = await deps.source.stat(current.dropboxFileId);
      if (!stat.exists) {
        const lastError =
          "The video is no longer in Dropbox (moved out of the gallery folder or deleted)";
        await store.update(current.id, {
          status: "failed",
          errorKind: "missing",
          lastError,
        });
        return { id: current.id, result: "failed", detail: lastError };
      }

      // 3. Replaced by a newer export.
      if (stat.contentHash !== current.contentHash) {
        if (current.uploadedBytes === 0 && !current.sessionUrl) {
          current = await store.update(current.id, {
            contentHash: stat.contentHash,
            sizeBytes: stat.size,
            fileName: stat.name,
          });
        } else {
          // The old version's session may already have finished (a run that
          // died before saving the id): keep that video rather than orphan it.
          if (current.sessionUrl) {
            const progress = await deps.youtube
              .querySession(current.sessionUrl, current.sizeBytes)
              .catch(() => null);
            if (progress?.done) {
              current = await store.update(current.id, {
                status: "uploaded",
                youtubeVideoId: progress.videoId,
                youtubeUrl: youtubeUrl(progress.videoId),
                youtubePrivacy: progress.privacy,
                uploadedAt: now(),
                sessionUrl: null,
                uploadedBytes: current.sizeBytes,
                errorKind: null,
                lastError: null,
                privacyCheckedAt: now(),
              });
              return { id: current.id, result: "uploaded" };
            }
          }
          const lastError =
            "Replaced by a newer export mid-upload; the new version uploads separately";
          await store.update(current.id, {
            status: "ignored",
            lastError,
            sessionUrl: null,
          });
          return { id: current.id, result: "ignored", detail: lastError };
        }
      }
      size = stat.size;
      fileName = stat.name;

      // 4. YouTube's maximum file size.
      if (size > MAX_YOUTUBE_BYTES) {
        const gb = (size / 1024 ** 3).toFixed(1);
        const lastError = `${gb} GB is over YouTube's 256 GB limit`;
        await store.update(current.id, {
          status: "failed",
          errorKind: "too_large",
          lastError,
        });
        return { id: current.id, result: "failed", detail: lastError };
      }

      // 5. Wait for Dropbox to finish saving a fresh export.
      const modifiedMs = Date.parse(stat.serverModified);
      if (Number.isFinite(modifiedMs) && now().getTime() - modifiedMs < SETTLE_MS) {
        const nextAttemptAt = new Date(modifiedMs + SETTLE_MS);
        await store.update(current.id, { nextAttemptAt });
        return { id: current.id, result: "deferred", detail: "Waiting for Dropbox to finish saving" };
      }

      // 6. Booking still has a delivered gallery.
      booking = await store.booking(current.bookingId);
      if (!booking) {
        const lastError = "The booking no longer has a delivered gallery";
        await store.update(current.id, {
          status: "failed",
          errorKind: "missing",
          lastError,
        });
        return { id: current.id, result: "failed", detail: lastError };
      }

      // 7. Resume an open session (or start a new one after a lost session).
      let sessionUrl = current.sessionUrl;
      let received = current.uploadedBytes;

      if (sessionUrl) {
        let progress: SessionProgress | null = null;
        try {
          progress = await deps.youtube.querySession(sessionUrl, size);
        } catch (error) {
          if (isYouTubeError(error) && error.sessionLost) {
            sessionUrl = null;
            received = 0;
            current = await store.update(current.id, {
              sessionUrl: null,
              uploadedBytes: 0,
            });
            progress = null;
          } else {
            throw error;
          }
        }
        if (progress?.done) {
          finalProgress = progress;
        } else if (progress) {
          received = progress.received;
        }
      }

      if (!finalProgress && !sessionUrl) {
        const allRows = await store.listForBooking(current.bookingId);
        const siblings = Array.from(
          new Set([
            ...allRows
              .filter((r) => r.status !== "ignored")
              .map((r) => r.fileName),
            fileName,
          ]),
        );
        const privacy = await deps.privacy();
        const meta = buildMetadata(booking, fileName, siblings, privacy);
        const startedAt = now();
        const url = await deps.youtube.startSession(meta, size, mimeTypeFor(fileName));
        // Persist the session BEFORE sending bytes, so a crash can always
        // recover the finished video with querySession instead of re-uploading.
        current = await store.update(current.id, {
          status: "uploading",
          sessionUrl: url,
          sessionStartedAt: startedAt,
          title: meta.title,
          requestedPrivacy: meta.privacy,
          uploadedBytes: 0,
        });
        sessionUrl = url;
        received = 0;
        requestedPrivacy = meta.privacy;
      }

      if (requestedPrivacy == null) {
        requestedPrivacy = current.requestedPrivacy ?? (await deps.privacy());
      }

      // 8. Send chunks until done or out of time.
      if (!finalProgress) {
        if (!sessionUrl) throw new Error("No upload session");
        const chunkBytes = deps.chunkBytes ?? DEFAULT_CHUNK_BYTES;
        let offset = received;
        let stalls = 0;
        while (offset < size && Date.now() < deadline) {
          const end = Math.min(offset + chunkBytes, size);
          const bytes = await deps.source.readRange(current.dropboxFileId, offset, end);
          const progress = await deps.youtube.putChunk(sessionUrl, bytes, offset, size);
          if (progress.done) {
            finalProgress = progress;
            break;
          }
          // YouTube kept nothing of that chunk three times running: give the
          // session a rest instead of resending until the deadline.
          stalls = progress.received > offset ? 0 : stalls + 1;
          if (stalls >= 3) throw new YouTubeError("YouTube stopped accepting upload chunks", "other", true);
          offset = progress.received;
          current = await store.update(current.id, { uploadedBytes: offset });
        }
        if (!finalProgress) {
          return { id: current.id, result: "partial" };
        }
      }
    } catch (error) {
      return await handleUploadError(deps, current, error);
    }

    // 9. Record the finished video. Kept outside the transient-error catch:
    // a persistence failure is a crash, recovered by querySession next run.
    if (!finalProgress) return { id: current.id, result: "partial" };

    const asked: YouTubePrivacy = requestedPrivacy ?? (await deps.privacy());
    const timestamp = now();
    const patch: Partial<YouTubeUpload> = {
      status: "uploaded",
      youtubeVideoId: finalProgress.videoId,
      youtubeUrl: youtubeUrl(finalProgress.videoId),
      youtubePrivacy: finalProgress.privacy,
      uploadedAt: timestamp,
      sessionUrl: null,
      uploadedBytes: size,
      errorKind: null,
      lastError: null,
      nextAttemptAt: null,
      privacyCheckedAt: timestamp,
    };
    if (finalProgress.privacy !== asked) {
      patch.lastError = mismatchMessage(finalProgress.privacy, asked);
    }
    current = await store.update(current.id, patch);

    if (current.thumbnailStatus == null) {
      current = await applyThumbnail(deps, current, booking);
    }
    return { id: current.id, result: "uploaded" };
  } finally {
    await store.update(row.id, { leaseUntil: null });
  }
}

export interface RunSummary {
  claimed: number;
  outcomes: UploadOutcome[];
}

export async function runUploads(
  deps: PipelineDeps,
  opts: { deadline: number; limit?: number },
): Promise<RunSummary> {
  const now = nowOf(deps);
  const leaseUntil = new Date(now.getTime() + 10 * 60_000);
  const rows = await deps.store.claimDue(now, leaseUntil, opts.limit ?? 5);
  const outcomes: UploadOutcome[] = [];
  let processed = 0;

  for (; processed < rows.length; processed++) {
    if (Date.now() >= opts.deadline) break;
    const row = rows[processed];
    try {
      outcomes.push(await processUpload(deps, row, opts.deadline));
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      console.error("YouTube upload crashed for row", row.id, message);
      outcomes.push({ id: row.id, result: "failed", detail: message });
      try {
        await deps.store.update(row.id, { leaseUntil: null });
      } catch {
        // Best effort; the lease expires on its own.
      }
    }
  }

  // Rows claimed but not reached before the deadline go back to the pool.
  for (let i = processed; i < rows.length; i++) {
    try {
      await deps.store.update(rows[i].id, { leaseUntil: null });
    } catch {
      // Best effort; the lease expires on its own.
    }
  }

  return { claimed: rows.length, outcomes };
}

export async function checkPrivacy(
  deps: PipelineDeps,
  opts?: { limit?: number },
): Promise<{ checked: number; fixed: number; deleted: number }> {
  const { store } = deps;
  const now = nowOf(deps);
  // Every 6 h at most: a locked video costs a videos.update (50 quota units)
  // per try, and uploads need that quota more.
  const checkedBefore = new Date(now.getTime() - PRIVACY_RECHECK_MS);
  const rows = await store.privacyMismatches(checkedBefore, opts?.limit ?? 10);

  let checked = 0;
  let fixed = 0;
  let deleted = 0;

  for (const row of rows) {
    if (row.manual || !row.youtubeVideoId || !row.requestedPrivacy) continue;
    const videoId = row.youtubeVideoId;
    const requested = row.requestedPrivacy;
    checked++;

    let reported: YouTubePrivacy | null;
    try {
      reported = await deps.youtube.getPrivacy(videoId);
    } catch {
      // Try again on the next sweep; leave the row untouched.
      continue;
    }

    if (reported === null) {
      await store.update(row.id, {
        youtubePrivacy: null,
        errorKind: "missing",
        lastError: "The video was deleted on YouTube",
        privacyCheckedAt: now,
      });
      deleted++;
      continue;
    }

    if (reported === requested) {
      await store.update(row.id, {
        youtubePrivacy: reported,
        errorKind: null,
        lastError: null,
        privacyCheckedAt: now,
      });
      fixed++;
      continue;
    }

    try {
      await deps.youtube.setPrivacy(videoId, requested);
      await store.update(row.id, {
        youtubePrivacy: requested,
        errorKind: null,
        lastError: null,
        privacyCheckedAt: now,
      });
      fixed++;
    } catch {
      await store.update(row.id, {
        youtubePrivacy: reported,
        privacyCheckedAt: now,
        lastError: mismatchMessage(reported, requested),
      });
    }
  }

  return { checked, fixed, deleted };
}

export interface SweepSummary {
  bookings: number;
  detected: number;
  uploads: RunSummary;
  privacy: { checked: number; fixed: number; deleted: number };
}

/** detect for every store.sweepBookingIds(since, now), then runUploads, then checkPrivacy. Detection errors for one booking are caught and logged (console.error, no secrets) and don't stop the rest. */
export async function runSweep(
  deps: PipelineDeps,
  opts: { deadline: number; since: Date },
): Promise<SweepSummary> {
  const now = nowOf(deps);
  const ids = await deps.store.sweepBookingIds(opts.since, now);
  let detected = 0;

  for (const bookingId of ids) {
    try {
      const result = await detectBookingVideos(deps, bookingId);
      detected += result.added.length;
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      console.error("YouTube detection failed for booking", bookingId, message);
    }
  }

  const uploads = await runUploads(deps, { deadline: opts.deadline });
  const privacy = await checkPrivacy(deps);
  return { bookings: ids.length, detected, uploads, privacy };
}

/** Manual "Retry"/"Upload now": see rules. Returns the updated row (null if not found). */
export async function retryUpload(
  deps: Pick<PipelineDeps, "store" | "now">,
  id: string,
): Promise<YouTubeUpload | null> {
  const row = await deps.store.get(id);
  if (!row) return null;

  if (row.youtubeVideoId) {
    const patch: Partial<YouTubeUpload> = {
      status: "uploaded",
      errorKind: null,
      lastError: null,
      privacyCheckedAt: null,
      leaseUntil: null,
    };
    if (row.thumbnailStatus === "failed") {
      patch.thumbnailStatus = null;
      patch.status = "pending";
      patch.nextAttemptAt = null;
    }
    return deps.store.update(id, patch);
  }

  return deps.store.update(id, {
    status: row.sessionUrl ? "uploading" : "pending",
    attempts: 0,
    nextAttemptAt: null,
    errorKind: null,
    lastError: null,
    leaseUntil: null,
  });
}

export async function ignoreUpload(
  deps: Pick<PipelineDeps, "store" | "now">,
  id: string,
): Promise<YouTubeUpload | null> {
  const row = await deps.store.get(id);
  if (!row) return null;
  if (row.youtubeVideoId) throw new Error("Already on YouTube");
  return deps.store.update(id, { status: "ignored", leaseUntil: null });
}

/** Lukas pastes a link he uploaded by hand: status uploaded, manual true, id/url set, session cleared, errors cleared. */
export async function attachExistingVideo(
  deps: Pick<PipelineDeps, "store" | "now">,
  id: string,
  input: string,
): Promise<YouTubeUpload> {
  const videoId = parseYouTubeId(input);
  if (!videoId) throw new Error("Not a YouTube link");

  const row = await deps.store.get(id);
  if (!row) throw new Error("Upload not found");
  if (row.youtubeVideoId && row.youtubeVideoId !== videoId) {
    throw new Error("This upload is already linked to a different YouTube video");
  }

  const now = nowOf(deps);
  return deps.store.update(id, {
    status: "uploaded",
    manual: true,
    youtubeVideoId: videoId,
    youtubeUrl: youtubeUrl(videoId),
    sessionUrl: null,
    sessionStartedAt: null,
    uploadedBytes: row.sizeBytes,
    uploadedAt: row.uploadedAt ?? now,
    errorKind: null,
    lastError: null,
    nextAttemptAt: null,
    leaseUntil: null,
  });
}
