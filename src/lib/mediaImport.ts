/**
 * Copying a shooter's Dropbox or Google Drive link into the job's Dropbox
 * folder, so the editing workflow keeps seeing raws in the same place as a
 * normal upload.
 *
 * The upload page's POST lists the link first (so a private/empty link fails
 * in front of the shooter, not silently), records the files that aren't
 * already in the job folder, and starts a normal upload batch for the
 * booking dialog. The copy itself runs in the background: first in the
 * request's after(), then in /api/cron/media-imports, a few files per run.
 * Files stream source → this function → a Dropbox upload session, so a big
 * folder never has to fit in memory, and every file's progress is committed
 * before the next run, so a timed-out function resumes rather than restarts.
 */

import { and, asc, eq, inArray, isNotNull, isNull, lt, or, sql } from "drizzle-orm";
import { revalidatePath } from "next/cache";
import { db } from "@/db";
import { bookings, mediaImportFiles, mediaImports, uploadBatches, type MediaImport, type MediaImportFile } from "@/db/schema";
import {
  ensureBookingUploadFolder,
  finishUploadBatch,
  formatBytes,
  parseMediaShareLink,
  recordUploadEvent,
  recordUploadProgress,
  safeRelativePath,
  startUploadBatch,
  uploadBookingRow,
  uploadRowAddress,
  type MediaShareLinkKind,
  type UploadBookingRow,
} from "./mediaUploads";
import {
  checkSaveUrlJob,
  listFolderFiles,
  listSharedLinkFiles,
  openSharedLinkFile,
  saveUrlToDropbox,
  uploadEmptyFile,
  uploadSessionAppend,
  uploadSessionFinish,
  uploadSessionStart,
} from "./dropbox";
import { googleDriveDirectUrl, listGoogleDriveFiles, openGoogleDriveFile } from "./googleDrive";
import { broadcastPush } from "./push";

/** Give a broken file three tries across runs, then let the batch report it. */
const MAX_ATTEMPTS = 3;
/** A run that hasn't touched its import in this long is gone; another may take over. */
const STALE_IMPORT_MS = 60 * 1000;
/** A file stuck mid-upload this long is retried from the start. */
const STALE_FILE_MS = 10 * 60 * 1000;
const MAX_FILES = 5000;
const CHUNK_BYTES = 8 * 1024 * 1024;
/** Don't fire an unbounded burst of save_url jobs at Dropbox in one run. */
const MAX_SAVE_URL_SUBMISSIONS = 100;
/** Probe/submit this many direct-fetch jobs at once. */
const SAVE_URL_BATCH = 10;
/** Poll at most this many in-flight save_url jobs per run. */
const MAX_SAVE_URL_POLLS = 100;

export interface MediaImportStartResult {
  importId?: string;
  url?: string;
  kind?: MediaShareLinkKind;
  /** Files that need copying. */
  files?: number;
  /** Files already in the job folder. */
  skipped?: number;
  error?: string;
}

interface ManifestFile {
  sourceRef: string;
  targetPath: string;
  size: number | null;
}

/**
 * The upload page's "paste a link" action: list the source, work out what
 * isn't already in the job folder, save the link on the booking, and queue
 * the copy. Throws nothing — errors come back as text the page can show.
 */
export async function startMediaShareImport(
  row: UploadBookingRow,
  rawUrl: unknown,
  headers: Headers
): Promise<MediaImportStartResult> {
  const link = parseMediaShareLink(rawUrl);
  if (!link) return { error: "Paste a Dropbox or Google Drive share link starting with https://" };

  let listing: {
    name: string | null;
    files: { path: string; size: number | null; sourceRef: string }[];
  };
  try {
    if (link.kind === "dropbox") {
      const dropbox = await listSharedLinkFiles(link.url);
      listing = {
        name: dropbox.name,
        files: dropbox.files.map((file) => ({
          path: file.path,
          size: file.size,
          // A single-file link isn't addressed by a path when downloading.
          sourceRef: dropbox.root === "file" ? "" : file.path,
        })),
      };
    } else {
      const drive = await listGoogleDriveFiles(link.url);
      listing = {
        name: drive.name,
        files: drive.files.map((file) => ({ path: file.path, size: file.size, sourceRef: file.id })),
      };
    }
  } catch (err) {
    console.error("media import: listing failed", err);
    return { error: importErrorMessage(err) };
  }
  if (listing.files.length === 0) return { error: "That link doesn't have any files in it." };
  if (listing.files.length > MAX_FILES) return { error: `That link has more than ${MAX_FILES} files.` };

  let folder: string;
  try {
    folder = await ensureBookingUploadFolder(row);
  } catch (err) {
    console.error("media import: couldn't make the job folder", err);
    return { error: "Couldn't get the job's Dropbox folder ready — try again in a moment." };
  }

  // What's already there, so re-pasting a link (or sending it after a normal
  // upload) doesn't make a second copy. A failed listing just means we might
  // re-send something; Dropbox's autorename keeps it from overwriting.
  const existing = new Map<string, number>();
  try {
    for (const file of await listFolderFiles(folder)) existing.set(file.path.toLowerCase(), file.size);
  } catch (err) {
    console.error("media import: couldn't list the job folder", err);
  }

  const pending: ManifestFile[] = [];
  const seen = new Set<string>();
  let skipped = 0;
  for (const file of listing.files) {
    const targetPath = safeRelativePath(file.path);
    if (!targetPath) {
      skipped++;
      continue;
    }
    const key = targetPath.toLowerCase();
    if (seen.has(key)) {
      skipped++;
      continue;
    }
    seen.add(key);
    const existingSize = existing.get(key);
    if (existingSize !== undefined && (file.size == null || existingSize === file.size)) {
      skipped++;
      continue;
    }
    pending.push({
      sourceRef: file.sourceRef,
      targetPath,
      size: file.size,
    });
  }

  if (pending.length === 0) {
    await saveBookingLink(row.id, link.url);
    await recordUploadEvent(row.id, "link", headers, `${link.kind}: ${link.url} (all ${skipped} already in Dropbox)`);
    revalidatePath("/booked");
    return { url: link.url, kind: link.kind, files: 0, skipped };
  }

  // A corrected link replaces an import still working on the old one.
  await db
    .update(mediaImports)
    .set({ status: "cancelled", finishedAt: new Date(), lastActivityAt: new Date() })
    .where(and(eq(mediaImports.bookingId, row.id), inArray(mediaImports.status, ["queued", "importing"])));

  const bytesTotal = pending.reduce((sum, file) => sum + (file.size ?? 0), 0);
  const [created] = await db
    .insert(mediaImports)
    .values({
      bookingId: row.id,
      sourceUrl: link.url,
      kind: link.kind,
      sourceName: listing.name,
      status: "queued",
      filesTotal: pending.length,
      filesSkipped: skipped,
      bytesTotal,
    })
    .returning({ id: mediaImports.id });
  if (!created) return { error: "Couldn't start the copy — try again." };

  for (let i = 0; i < pending.length; i += 500) {
    await db.insert(mediaImportFiles).values(
      pending.slice(i, i + 500).map((file) => ({
        importId: created.id,
        sourceRef: file.sourceRef,
        targetPath: file.targetPath,
        size: file.size,
      }))
    );
  }

  let batchId: string | null = null;
  try {
    batchId = await startUploadBatch(row, { files: pending.length, bytes: bytesTotal, skipped }, headers, { notify: false });
    await db.update(mediaImports).set({ batchId }).where(eq(mediaImports.id, created.id));
  } catch (err) {
    // The copy can still run; the worker makes a batch if this one failed.
    console.error("media import: could not start the tracking batch", err);
  }

  await saveBookingLink(row.id, link.url);
  await recordUploadEvent(
    row.id,
    "link",
    headers,
    `${link.kind}: ${link.url} (${pending.length} files, ${skipped} already there)`
  );
  revalidatePath("/booked");

  await broadcastPush({
    title: `${row.shooterName ?? "Shooter"} sent a ${kindLabel(link.kind)} link`,
    body: `Copying ${plural(pending.length, "file")}${bytesTotal > 0 ? ` (${formatBytes(bytesTotal)})` : ""} into Dropbox · ${uploadRowAddress(row) ?? "a job"}`,
    url: "/booked",
  }).catch((err) => console.error("media import push failed", err));

  return { importId: created.id, url: link.url, kind: link.kind, files: pending.length, skipped };
}

async function saveBookingLink(bookingId: string, url: string): Promise<void> {
  await db.update(bookings).set({ mediaShareLink: url, mediaShareLinkAt: new Date() }).where(eq(bookings.id, bookingId));
}

/**
 * Copy pending files until the deadline. Safe to run concurrently: the import
 * row is claimed with a status/time guard, each file is claimed one at a time,
 * and the final "done" check counts a file still uploading, so a second
 * worker can't close the batch out from under the first.
 */
export async function runMediaImport(
  importId: string,
  options?: { deadline?: number }
): Promise<{ state: "missing" | "busy" | "more" | "done" | "cancelled" | "error" }> {
  const deadline = options?.deadline ?? Date.now() + 4 * 60 * 1000;
  const [imp] = await db.select().from(mediaImports).where(eq(mediaImports.id, importId));
  if (!imp) return { state: "missing" };
  if (imp.status === "done" || imp.status === "cancelled" || imp.status === "error") return { state: imp.status };

  const stale = new Date(Date.now() - STALE_IMPORT_MS);
  const [claimed] = await db
    .update(mediaImports)
    .set({ status: "importing", startedAt: imp.startedAt ?? new Date(), lastActivityAt: new Date() })
    .where(
      and(
        eq(mediaImports.id, importId),
        or(
          eq(mediaImports.status, "queued"),
          and(eq(mediaImports.status, "importing"), lt(mediaImports.lastActivityAt, stale))
        )
      )
    )
    .returning();
  if (!claimed) return { state: "busy" };

  const row = await uploadBookingRow(claimed.bookingId);
  if (!row) return markImportError(importId, "The booking behind this link is gone.", claimed.batchId);

  let folder: string;
  try {
    folder = await ensureBookingUploadFolder(row);
  } catch (err) {
    console.error("media import: no folder", err);
    return markImportError(importId, "Couldn't get the job's Dropbox folder ready.", claimed.batchId);
  }

  // Reset files a dead worker left mid-upload, so this run retries them. A
  // file waiting on a save_url job goes back to "saving" (keep its job id);
  // anything else restarts from pending.
  const staleFile = new Date(Date.now() - STALE_FILE_MS);
  await db
    .update(mediaImportFiles)
    .set({ status: "saving", updatedAt: new Date() })
    .where(
      and(
        eq(mediaImportFiles.importId, importId),
        eq(mediaImportFiles.status, "uploading"),
        isNotNull(mediaImportFiles.dropboxJobId),
        lt(mediaImportFiles.updatedAt, staleFile)
      )
    );
  await db
    .update(mediaImportFiles)
    .set({ status: "pending", updatedAt: new Date() })
    .where(
      and(
        eq(mediaImportFiles.importId, importId),
        eq(mediaImportFiles.status, "uploading"),
        isNull(mediaImportFiles.dropboxJobId),
        lt(mediaImportFiles.updatedAt, staleFile)
      )
    );

  let batchId = claimed.batchId;
  if (!batchId) {
    try {
      batchId = await startUploadBatch(
        row,
        { files: claimed.filesTotal, bytes: claimed.bytesTotal, skipped: claimed.filesSkipped },
        new Headers(),
        { notify: false }
      );
      await db.update(mediaImports).set({ batchId }).where(eq(mediaImports.id, importId));
    } catch (err) {
      console.error("media import: no tracking batch", err);
    }
  }

  // Finish any save_url jobs Dropbox ran for us. These files never came
  // through this app; a poll is all that's left.
  await pollSavingFiles(row, batchId, importId, deadline);

  let saveUrlSubmissions = 0;
  for (;;) {
    if (Date.now() >= deadline) break;
    const [current] = await db
      .select({ status: mediaImports.status })
      .from(mediaImports)
      .where(eq(mediaImports.id, importId));
    if (!current) return { state: "missing" };
    if (current.status === "cancelled" || current.status === "done" || current.status === "error") {
      return { state: current.status };
    }

    // Submit a batch of Dropbox-fetch jobs concurrently instead of one at a
    // time. Ten probes/submissions in flight turns a 250-file folder from
    // half an hour of waves into a couple of minutes.
    if (saveUrlSubmissions < MAX_SAVE_URL_SUBMISSIONS) {
      const submitted = await submitSaveUrlBatch(
        claimed,
        row,
        batchId,
        importId,
        folder,
        MAX_SAVE_URL_SUBMISSIONS - saveUrlSubmissions
      );
      saveUrlSubmissions += submitted;
      if (submitted > 0) continue;
    }

    const [next] = await db
      .select()
      .from(mediaImportFiles)
      .where(and(eq(mediaImportFiles.importId, importId), eq(mediaImportFiles.status, "pending")))
      .orderBy(asc(mediaImportFiles.createdAt), asc(mediaImportFiles.id))
      .limit(1);
    if (!next) break;

    const nextDirect = next.attempts === 0 ? directUrlFor(claimed, next) : null;
    if (nextDirect) {
      // Budget is used up: leave it for the next run rather than streaming it.
      if (saveUrlSubmissions >= MAX_SAVE_URL_SUBMISSIONS) break;
      // Another worker may have claimed the candidates between the batch's
      // SELECT and its claim; try the batch again in a moment.
      await new Promise((resolve) => setTimeout(resolve, 250));
      continue;
    }

    const [file] = await db
      .update(mediaImportFiles)
      .set({
        status: "uploading",
        attempts: sql`${mediaImportFiles.attempts} + 1`,
        updatedAt: new Date(),
      })
      .where(and(eq(mediaImportFiles.id, next.id), eq(mediaImportFiles.status, "pending")))
      .returning();
    if (!file) continue;

    await db.update(mediaImports).set({ lastActivityAt: new Date() }).where(eq(mediaImports.id, importId));

    try {
      const size = await copyOneFile(claimed, file.sourceRef, file.targetPath, folder);
      await markFileDone(row, batchId, importId, file, size);
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      console.error(`media import: ${file.targetPath} failed`, err);
      if (file.attempts >= MAX_ATTEMPTS) {
        await db
          .update(mediaImportFiles)
          .set({ status: "failed", error: message.slice(0, 500), updatedAt: new Date() })
          .where(eq(mediaImportFiles.id, file.id));
        await db
          .update(mediaImports)
          .set({
            filesFailed: sql`${mediaImports.filesFailed} + 1`,
            lastError: message.slice(0, 1000),
            lastActivityAt: new Date(),
          })
          .where(eq(mediaImports.id, importId));
        if (batchId) {
          await recordUploadProgress(
            row,
            batchId,
            {
              doneFiles: 0,
              doneBytes: 0,
              recovered: 0,
              failed: [{ path: file.targetPath, error: message }],
            },
            new Headers()
          );
        }
      } else {
        await db
          .update(mediaImportFiles)
          .set({ status: "pending", error: message.slice(0, 500), updatedAt: new Date() })
          .where(eq(mediaImportFiles.id, file.id));
      }
    }
  }

  // save_url jobs often finish in seconds; give them a couple of short
  // rounds so a small folder can finish in this run, then let the cron take
  // the rest. (Each poll settles every job Dropbox has completed.)
  for (let round = 0; round < 3 && Date.now() < deadline; round++) {
    const [waiting] = await db
      .select({ n: sql<number>`count(*)::int` })
      .from(mediaImportFiles)
      .where(and(eq(mediaImportFiles.importId, importId), eq(mediaImportFiles.status, "saving")));
    if ((waiting?.n ?? 0) === 0) break;
    await new Promise((resolve) => setTimeout(resolve, 2000));
    await pollSavingFiles(row, batchId, importId, deadline);
  }

  const [left] = await db
    .select({ n: sql<number>`count(*)::int` })
    .from(mediaImportFiles)
    .where(
      and(eq(mediaImportFiles.importId, importId), inArray(mediaImportFiles.status, ["pending", "uploading", "saving"]))
    );
  if ((left?.n ?? 0) > 0) return { state: "more" };

  await db
    .update(mediaImports)
    .set({ status: "done", finishedAt: new Date(), lastActivityAt: new Date() })
    .where(eq(mediaImports.id, importId));
  if (batchId) await finishUploadBatch(row, batchId, new Headers());
  revalidatePath("/booked");
  return { state: "done" };
}

/**
 * Poll in-flight save_url jobs and settle the ones Dropbox has finished.
 * Each file is claimed (saving → uploading) so concurrent runs can't count
 * the same job twice; in-progress jobs are put back to "saving".
 */
async function pollSavingFiles(
  row: UploadBookingRow,
  batchId: string | null,
  importId: string,
  deadline: number
): Promise<void> {
  const saving = await db
    .select()
    .from(mediaImportFiles)
    .where(and(eq(mediaImportFiles.importId, importId), eq(mediaImportFiles.status, "saving")))
    .orderBy(asc(mediaImportFiles.updatedAt))
    .limit(MAX_SAVE_URL_POLLS);

  for (const candidate of saving) {
    if (Date.now() >= deadline) return;
    const [file] = await db
      .update(mediaImportFiles)
      .set({ status: "uploading", updatedAt: new Date() })
      .where(and(eq(mediaImportFiles.id, candidate.id), eq(mediaImportFiles.status, "saving")))
      .returning();
    if (!file) continue;
    if (!file.dropboxJobId) {
      await db
        .update(mediaImportFiles)
        .set({ status: "pending", updatedAt: new Date() })
        .where(eq(mediaImportFiles.id, file.id));
      continue;
    }
    try {
      const result = await checkSaveUrlJob(file.dropboxJobId);
      if (result.status === "in_progress") {
        await db
          .update(mediaImportFiles)
          .set({ status: "saving", updatedAt: new Date() })
          .where(eq(mediaImportFiles.id, file.id));
        continue;
      }
      if (result.status === "complete") {
        await markFileDone(row, batchId, importId, file, result.size);
      } else {
        // Dropbox couldn't fetch it; stream it instead on the next claim.
        await db
          .update(mediaImportFiles)
          .set({ status: "pending", dropboxJobId: null, error: result.error.slice(0, 500), updatedAt: new Date() })
          .where(eq(mediaImportFiles.id, file.id));
      }
    } catch (err) {
      // A poll failure is transient; leave the job alone for the next run.
      console.error("media import: save_url poll failed", err);
      await db
        .update(mediaImportFiles)
        .set({ status: "saving", updatedAt: new Date() })
        .where(eq(mediaImportFiles.id, file.id));
    }
  }
}

/** The cron's entry point: a few queued/stale imports, until the function's budget runs out. */
export async function runPendingMediaImports(deadline: number): Promise<{ processed: number; more: boolean }> {
  const stale = new Date(Date.now() - STALE_IMPORT_MS);
  const rows = await db
    .select({ id: mediaImports.id })
    .from(mediaImports)
    .where(
      or(
        eq(mediaImports.status, "queued"),
        and(eq(mediaImports.status, "importing"), lt(mediaImports.lastActivityAt, stale))
      )
    )
    .orderBy(asc(mediaImports.createdAt))
    .limit(20);

  let processed = 0;
  for (const row of rows) {
    if (Date.now() >= deadline) break;
    const result = await runMediaImport(row.id, { deadline });
    if (result.state !== "busy") processed++;
  }
  return { processed, more: processed < rows.length };
}

/**
 * Claim and hand up to SAVE_URL_BATCH direct-eligible files to Dropbox at
 * once. All probes run in parallel, then all save_url jobs start in parallel;
 * files that can't use the direct path go back to pending (with attempts
 * bumped) so the main loop streams them. Returns how many jobs were started.
 */
async function submitSaveUrlBatch(
  imp: MediaImport,
  row: UploadBookingRow,
  batchId: string | null,
  importId: string,
  folder: string,
  budget: number
): Promise<number> {
  const limit = Math.min(SAVE_URL_BATCH, budget);
  if (limit <= 0) return 0;

  // Plenty of candidates, so a run of non-direct files (a Dropbox folder
  // link) doesn't hide the direct ones further down the list.
  const candidates = await db
    .select()
    .from(mediaImportFiles)
    .where(
      and(
        eq(mediaImportFiles.importId, importId),
        eq(mediaImportFiles.status, "pending"),
        eq(mediaImportFiles.attempts, 0)
      )
    )
    .orderBy(asc(mediaImportFiles.createdAt), asc(mediaImportFiles.id))
    .limit(500);

  const direct = candidates
    .map((file) => ({ file, url: directUrlFor(imp, file) }))
    .filter((entry): entry is { file: MediaImportFile; url: string } => !!entry.url)
    .slice(0, limit);
  if (direct.length === 0) return 0;

  const urls = new Map(direct.map((entry) => [entry.file.id, entry.url]));
  const claimed = await db
    .update(mediaImportFiles)
    .set({
      status: "uploading",
      attempts: sql`${mediaImportFiles.attempts} + 1`,
      updatedAt: new Date(),
    })
    .where(
      and(
        eq(mediaImportFiles.importId, importId),
        inArray(
          mediaImportFiles.id,
          direct.map((entry) => entry.file.id)
        ),
        eq(mediaImportFiles.status, "pending")
      )
    )
    .returning();
  if (claimed.length === 0) return 0;

  await db.update(mediaImports).set({ lastActivityAt: new Date() }).where(eq(mediaImports.id, importId));

  const probes = await Promise.all(
    claimed.map(async (file) => {
      const url = urls.get(file.id)!;
      return { file, url, ok: await probeDirectUrl(url) };
    })
  );

  let submitted = 0;
  await Promise.all(
    probes.map(async ({ file, url, ok }) => {
      if (!ok) {
        await db
          .update(mediaImportFiles)
          .set({ status: "pending", updatedAt: new Date() })
          .where(eq(mediaImportFiles.id, file.id));
        return;
      }
      try {
        const saved = await saveUrlToDropbox(`${folder.replace(/\/+$/, "")}/${file.targetPath}`, url);
        submitted++;
        if (saved.status === "complete") {
          await markFileDone(row, batchId, importId, file, saved.size);
        } else {
          await db
            .update(mediaImportFiles)
            .set({ status: "saving", dropboxJobId: saved.jobId, error: null, updatedAt: new Date() })
            .where(eq(mediaImportFiles.id, file.id));
        }
      } catch (err) {
        console.error(`media import: save_url for ${file.targetPath} failed; streaming`, err);
        await db
          .update(mediaImportFiles)
          .set({ status: "pending", updatedAt: new Date() })
          .where(eq(mediaImportFiles.id, file.id));
      }
    })
  );
  return submitted;
}

/**
 * One file done (either streamed through us or fetched by Dropbox's
 * save_url): mark it, bump the import and the booking's upload batch.
 */
async function markFileDone(
  row: UploadBookingRow,
  batchId: string | null,
  importId: string,
  file: MediaImportFile,
  size: number
): Promise<void> {
  await db
    .update(mediaImportFiles)
    .set({ status: "done", size, error: null, dropboxJobId: null, updatedAt: new Date() })
    .where(eq(mediaImportFiles.id, file.id));
  await db
    .update(mediaImports)
    .set({
      filesDone: sql`${mediaImports.filesDone} + 1`,
      bytesDone: sql`${mediaImports.bytesDone} + ${size}`,
      lastActivityAt: new Date(),
    })
    .where(eq(mediaImports.id, importId));
  if (batchId) {
    await recordUploadProgress(
      row,
      batchId,
      { doneFiles: 1, doneBytes: size, recovered: 0, failed: [] },
      new Headers()
    );
  }
}

/**
 * A URL Dropbox can fetch directly, or null when only we can read it.
 * Google Drive files have one; a Dropbox single-file link can use dl=1.
 * A Dropbox folder link doesn't expose per-file URLs, so those stream.
 */
function directUrlFor(imp: MediaImport, file: MediaImportFile): string | null {
  if (imp.kind === "drive") return googleDriveDirectUrl(file.sourceRef);
  if (file.sourceRef) return null;
  try {
    const url = new URL(imp.sourceUrl);
    url.searchParams.set("dl", "1");
    return url.toString();
  } catch {
    return null;
  }
}

/**
 * A cheap one-byte GET to confirm the URL really returns file bytes, not
 * Google's virus-scan confirmation page. The body is cancelled immediately;
 * this is not a download. False just means "stream it the old way."
 */
async function probeDirectUrl(url: string): Promise<boolean> {
  try {
    const res = await fetch(url, {
      method: "GET",
      headers: { Range: "bytes=0-0" },
      redirect: "follow",
      cache: "no-store",
      signal: AbortSignal.timeout(15_000),
    });
    const type = (res.headers.get("content-type") ?? "").toLowerCase();
    const direct = res.ok && !!res.headers.get("content-disposition") && !type.includes("text/html");
    await res.body?.cancel().catch(() => {});
    return direct;
  } catch {
    return false;
  }
}

/**
 * One file: open the source stream, then copy it into the job folder through
 * a Dropbox upload session. Returns the number of bytes that landed.
 */
async function copyOneFile(
  imp: MediaImport,
  sourceRef: string,
  targetPath: string,
  folder: string
): Promise<number> {
  const target = `${folder.replace(/\/+$/, "")}/${targetPath}`;
  if (imp.kind === "dropbox") {
    const source = await openSharedLinkFile(imp.sourceUrl, sourceRef || null);
    return copyStream(source.response, target);
  }
  const source = await openGoogleDriveFile(sourceRef);
  return copyStream(source.response, target);
}

async function copyStream(response: Response, target: string): Promise<number> {
  const body = response.body;
  if (!body) throw new Error("The source returned no file data");
  try {
    let sessionId: string | null = null;
    let pending: Uint8Array | null = null;
    let offset = 0;
    for await (const chunk of readChunks(body, CHUNK_BYTES)) {
      if (!sessionId) sessionId = await uploadSessionStart();
      if (pending) {
        await uploadSessionAppend(sessionId, offset, false, pending);
        offset += pending.byteLength;
      }
      pending = chunk;
    }
    if (!sessionId) return (await uploadEmptyFile(target)).size;
    if (!pending) throw new Error("The source returned no file data");
    await uploadSessionAppend(sessionId, offset, true, pending);
    offset += pending.byteLength;
    return (await uploadSessionFinish(sessionId, offset, target)).size;
  } catch (err) {
    await body.cancel().catch(() => {});
    throw err;
  }
}

/** Split a web stream into upload-sized byte arrays without buffering the whole file. */
async function* readChunks(body: ReadableStream<Uint8Array>, size: number): AsyncGenerator<Uint8Array> {
  const reader = body.getReader();
  let buffer = new Uint8Array(size);
  let used = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value) continue;
      let offset = 0;
      while (offset < value.byteLength) {
        const take = Math.min(size - used, value.byteLength - offset);
        buffer.set(value.subarray(offset, offset + take), used);
        used += take;
        offset += take;
        if (used === size) {
          yield buffer;
          buffer = new Uint8Array(size);
          used = 0;
        }
      }
    }
    if (used > 0) yield buffer.subarray(0, used);
  } finally {
    reader.releaseLock();
  }
}

async function markImportError(
  importId: string,
  message: string,
  batchId: string | null
): Promise<{ state: "error" }> {
  await db
    .update(mediaImports)
    .set({ status: "error", lastError: message.slice(0, 1000), finishedAt: new Date(), lastActivityAt: new Date() })
    .where(eq(mediaImports.id, importId));
  if (batchId) {
    // Don't leave the booking dialog showing an upload that will never move.
    await db
      .update(uploadBatches)
      .set({
        finishedAt: new Date(),
        filesFailed: sql`greatest(${uploadBatches.filesFailed}, ${uploadBatches.filesTotal})`,
        lastActivityAt: new Date(),
      })
      .where(eq(uploadBatches.id, batchId));
  }
  return { state: "error" };
}

function importErrorMessage(err: unknown): string {
  const message = err instanceof Error ? err.message : String(err);
  if (/password/i.test(message)) return "That link is password-protected — remove the password or upload the files here.";
  if (/shared publicly|isn't public|sign in|ServiceLogin|access denied|permission/i.test(message)) {
    return "Couldn't open that link — make sure it's set to “Anyone with the link”.";
  }
  if (/quota|too many users/i.test(message)) return "Google Drive is temporarily limiting downloads from that link — try again later.";
  if (/more than \d+ files/i.test(message)) return message;
  return "Couldn't read that link — double-check it's a Dropbox or Google Drive share link.";
}

function kindLabel(kind: MediaShareLinkKind): string {
  return kind === "drive" ? "Google Drive" : "Dropbox";
}

function plural(n: number, word: string): string {
  return `${n} ${word}${n === 1 ? "" : "s"}`;
}
