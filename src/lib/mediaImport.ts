/**
 * Copying a shooter's Dropbox or Google Drive link into the job's Dropbox
 * folder, so the editing workflow keeps seeing raws in the same place as a
 * normal upload.
 *
 * The upload page's POST lists the link first (so a private/empty link fails
 * in front of the shooter, not silently), records the files that aren't
 * already in the job folder, and starts a normal upload batch for the
 * booking dialog. The copy itself runs in the background: first in the
 * request's after(), then in /api/cron/media-imports, six files at a time.
 * Files with a direct URL (Google Drive, Dropbox single-file links) are
 * fetched by Dropbox itself (save_url); the rest stream source → this
 * function → a Dropbox upload session, so a big folder never has to fit in
 * memory. A streamed file's session and offset are saved after every chunk,
 * so a run that times out mid-file resumes there rather than restarting.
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
  uploadFolderFor,
  uploadFolderListing,
  uploadRowAddress,
  type MediaShareLinkKind,
  type UploadBookingRow,
} from "./mediaUploads";
import {
  checkSaveUrlJob,
  listSharedLinkFiles,
  openSharedLinkFile,
  saveUrlToDropbox,
  uploadEmptyFile,
  uploadSessionAppendSequential,
  UploadSessionRestartError,
  uploadSessionFinish,
  uploadSessionStart,
} from "./dropbox";
import { googleDriveDirectUrl, listGoogleDriveFiles, openGoogleDriveFile } from "./googleDrive";
import { broadcastPush } from "./push";

/** Give a broken file three tries across runs, then let the batch report it. */
const MAX_ATTEMPTS = 3;
/** A run that hasn't touched its import in this long is gone; another may take over. */
const STALE_IMPORT_MS = 60 * 1000;
/** How often a run refreshes its claim (well inside STALE_IMPORT_MS). */
const HEARTBEAT_MS = 15 * 1000;
/** A file with no progress this long belonged to a dead run. Streamed files touch it every chunk. */
const STALE_FILE_MS = 2 * 60 * 1000;
const MAX_FILES = 5000;
const CHUNK_BYTES = 8 * 1024 * 1024;
/** Files copying at once in one run. */
const LANES = 6;
/** Imports one cron run works on side by side. */
const IMPORTS_AT_ONCE = 3;
/** save_url jobs running at once per import; past this, lanes stream instead. */
const MAX_SAVE_URL_IN_FLIGHT = 20;
/** A save_url job still "in progress" after this is abandoned and the file streamed. */
const SAVE_URL_GIVE_UP_MS = 30 * 60 * 1000;
const POLL_EVERY_MS = 3000;
const POLL_BATCH = 10;
/** A source that sends nothing for this long is dropped (and retried). */
const READ_IDLE_MS = 90 * 1000;
/** Don't start a new file this close to the deadline. */
const CLAIM_CUTOFF_MS = 10 * 1000;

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

  // What's already there, so re-pasting a link (or sending it after a normal
  // upload) doesn't make a second copy. A failed listing just means we might
  // re-send something; Dropbox's autorename keeps it from overwriting.
  const existing = new Map<string, number>();
  try {
    const listed = await uploadFolderListing(row);
    for (const file of listed.files) existing.set(file.path.toLowerCase(), file.size);
  } catch (err) {
    console.error("media import: couldn't list the job folder", err);
    try {
      await ensureBookingUploadFolder(row);
    } catch (err2) {
      console.error("media import: couldn't make the job folder", err2);
      return { error: "Couldn't get the job's Dropbox folder ready — try again in a moment." };
    }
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
 * Copy pending files until the deadline. One run owns an import at a time
 * (claimed with a status/time guard and kept with a heartbeat), and inside it
 * LANES files copy at once: each lane claims a file (FOR UPDATE SKIP LOCKED),
 * hands it to Dropbox's save_url when the source has a direct URL, or streams
 * it otherwise. A poller settles save_url jobs every few seconds while the
 * lanes work, so finished files show up live instead of at the end of a run.
 * A streamed file saves its upload session and offset after every chunk, so
 * a run that ends (or dies) mid-file resumes there instead of starting over.
 */
export async function runMediaImport(
  importId: string,
  options?: { deadline?: number }
): Promise<{ state: "missing" | "busy" | "more" | "done" | "cancelled" | "error" }> {
  const deadline = options?.deadline ?? Date.now() + 3.5 * 60 * 1000;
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
    // The stored path is enough: save_url and upload sessions make missing parent folders themselves.
    folder = await uploadFolderFor(row);
  } catch (err) {
    console.error("media import: no folder", err);
    return markImportError(importId, "Couldn't get the job's Dropbox folder ready.", claimed.batchId);
  }

  // Files a dead run left mid-copy: back to "saving" if Dropbox has a job for
  // them, else to pending (a streamed one keeps its session and resumes).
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

  const ctx: RunCtx = {
    imp: claimed,
    row,
    batchId,
    importId,
    folder: folder.replace(/\/+$/, ""),
    deadline,
    stopped: false,
    savingInFlight: await countFiles(importId, ["saving"]),
    lanesActive: LANES,
  };
  const heartbeat = setInterval(() => void beat(ctx), HEARTBEAT_MS);
  try {
    await Promise.all([
      pollSaveJobs(ctx),
      ...Array.from({ length: LANES }, () =>
        lane(ctx).finally(() => {
          ctx.lanesActive--;
        })
      ),
    ]);
  } finally {
    clearInterval(heartbeat);
  }

  if (ctx.stopped) {
    const [current] = await db.select({ status: mediaImports.status }).from(mediaImports).where(eq(mediaImports.id, importId));
    if (!current) return { state: "missing" };
    if (current.status !== "importing") return { state: current.status === "queued" ? "more" : current.status };
  }

  if ((await countFiles(importId, ["pending", "uploading", "saving"])) > 0) {
    // Hand it straight back to the queue, so the next cron run picks it up
    // now instead of waiting for this claim to look stale.
    await db
      .update(mediaImports)
      .set({ status: "queued", lastActivityAt: new Date() })
      .where(and(eq(mediaImports.id, importId), eq(mediaImports.status, "importing")));
    return { state: "more" };
  }

  const [finished] = await db
    .update(mediaImports)
    .set({ status: "done", finishedAt: new Date(), lastActivityAt: new Date() })
    .where(and(eq(mediaImports.id, importId), eq(mediaImports.status, "importing")))
    .returning({ id: mediaImports.id });
  if (finished && batchId) await finishUploadBatch(row, batchId, new Headers());
  revalidatePath("/booked");
  return { state: finished ? "done" : "cancelled" };
}

interface RunCtx {
  imp: MediaImport;
  row: UploadBookingRow;
  batchId: string | null;
  importId: string;
  folder: string;
  deadline: number;
  /** Cancelled (a newer link replaced it) or lost the claim: lanes stop at the next chunk. */
  stopped: boolean;
  /** save_url jobs Dropbox is running for this import (plus ones being submitted). */
  savingInFlight: number;
  lanesActive: number;
}

/** Out of time (or stopped) mid-file: progress is saved, the file goes back to pending. */
class HandoffError extends Error {}

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/** Keeps the claim alive and notices a cancel. */
async function beat(ctx: RunCtx): Promise<void> {
  try {
    const [current] = await db
      .update(mediaImports)
      .set({ lastActivityAt: new Date() })
      .where(and(eq(mediaImports.id, ctx.importId), eq(mediaImports.status, "importing")))
      .returning({ id: mediaImports.id });
    if (!current) ctx.stopped = true;
  } catch (err) {
    console.error("media import: heartbeat failed", err);
  }
}

async function countFiles(importId: string, statuses: MediaImportFile["status"][]): Promise<number> {
  const [row] = await db
    .select({ n: sql<number>`count(*)::int` })
    .from(mediaImportFiles)
    .where(and(eq(mediaImportFiles.importId, importId), inArray(mediaImportFiles.status, statuses)));
  return row?.n ?? 0;
}

/** The next pending file, claimed atomically so parallel lanes (or runs) never take the same one. */
async function claimNextFile(importId: string): Promise<MediaImportFile | null> {
  const next = db
    .select({ id: mediaImportFiles.id })
    .from(mediaImportFiles)
    .where(and(eq(mediaImportFiles.importId, importId), eq(mediaImportFiles.status, "pending")))
    .orderBy(asc(mediaImportFiles.createdAt), asc(mediaImportFiles.id))
    .limit(1)
    .for("update", { skipLocked: true });
  const [file] = await db
    .update(mediaImportFiles)
    .set({ status: "uploading", attempts: sql`${mediaImportFiles.attempts} + 1`, updatedAt: new Date() })
    .where(and(inArray(mediaImportFiles.id, next), eq(mediaImportFiles.status, "pending")))
    .returning();
  return file ?? null;
}

async function lane(ctx: RunCtx): Promise<void> {
  while (!ctx.stopped && Date.now() < ctx.deadline - CLAIM_CUTOFF_MS) {
    const file = await claimNextFile(ctx.importId);
    if (!file) {
      // Nothing left to claim, but a save_url job that fails comes back as
      // pending; stay around for those while any are running.
      if (ctx.savingInFlight > 0) {
        await sleep(POLL_EVERY_MS);
        continue;
      }
      return;
    }
    await processFile(ctx, file);
  }
}

async function processFile(ctx: RunCtx, file: MediaImportFile): Promise<void> {
  try {
    // First try: let Dropbox fetch it itself (no bytes through here), unless
    // enough jobs are already running — then stream it so both paths stay busy.
    if (file.attempts === 1 && !file.uploadSessionId && ctx.savingInFlight < MAX_SAVE_URL_IN_FLIGHT) {
      const url = directUrlFor(ctx.imp, file);
      if (url && (await trySaveUrl(ctx, file, url))) return;
    }
    const size = await copyOneFile(ctx, file);
    await markFileDone(ctx, file, size);
  } catch (err) {
    if (err instanceof HandoffError) {
      // Not a failure: give the attempt back.
      await db
        .update(mediaImportFiles)
        .set({ status: "pending", attempts: sql`greatest(${mediaImportFiles.attempts} - 1, 0)`, updatedAt: new Date() })
        .where(and(eq(mediaImportFiles.id, file.id), eq(mediaImportFiles.status, "uploading")));
      return;
    }
    const message = err instanceof Error ? err.message : String(err);
    console.error(`media import: ${file.targetPath} failed (try ${file.attempts})`, err);
    if (file.attempts >= MAX_ATTEMPTS) {
      const [failed] = await db
        .update(mediaImportFiles)
        .set({ status: "failed", error: message.slice(0, 500), updatedAt: new Date() })
        .where(and(eq(mediaImportFiles.id, file.id), eq(mediaImportFiles.status, "uploading")))
        .returning({ id: mediaImportFiles.id });
      if (!failed) return;
      await db
        .update(mediaImports)
        .set({ filesFailed: sql`${mediaImports.filesFailed} + 1`, lastError: message.slice(0, 1000), lastActivityAt: new Date() })
        .where(eq(mediaImports.id, ctx.importId));
      if (ctx.batchId) {
        await recordUploadProgress(
          ctx.row,
          ctx.batchId,
          { doneFiles: 0, doneBytes: 0, recovered: 0, failed: [{ path: file.targetPath, error: message }] },
          new Headers()
        );
      }
    } else {
      await db
        .update(mediaImportFiles)
        .set({ status: "pending", error: message.slice(0, 500), updatedAt: new Date() })
        .where(and(eq(mediaImportFiles.id, file.id), eq(mediaImportFiles.status, "uploading")));
    }
  }
}

/** Probe, then start a save_url job. False = stream it instead. */
async function trySaveUrl(ctx: RunCtx, file: MediaImportFile, url: string): Promise<boolean> {
  ctx.savingInFlight++; // reserve the slot before the probe so lanes don't overshoot the cap
  let running = false;
  try {
    if (!(await probeDirectUrl(url))) return false;
    const saved = await saveUrlToDropbox(`${ctx.folder}/${file.targetPath}`, url);
    if (saved.status === "complete") {
      await markFileDone(ctx, file, saved.size);
      return true;
    }
    await db
      .update(mediaImportFiles)
      .set({ status: "saving", dropboxJobId: saved.jobId, jobStartedAt: new Date(), error: null, updatedAt: new Date() })
      .where(eq(mediaImportFiles.id, file.id));
    running = true;
    return true;
  } catch (err) {
    console.error(`media import: save_url for ${file.targetPath} failed; streaming`, err);
    return false;
  } finally {
    if (!running) ctx.savingInFlight = Math.max(0, ctx.savingInFlight - 1);
  }
}

/** Settles finished save_url jobs every few seconds while the lanes copy. */
async function pollSaveJobs(ctx: RunCtx): Promise<void> {
  for (;;) {
    if (ctx.stopped || Date.now() >= ctx.deadline) return;
    const saving = await db
      .select()
      .from(mediaImportFiles)
      .where(and(eq(mediaImportFiles.importId, ctx.importId), eq(mediaImportFiles.status, "saving")))
      .orderBy(asc(mediaImportFiles.updatedAt))
      .limit(MAX_SAVE_URL_IN_FLIGHT * 3);
    for (let i = 0; i < saving.length; i += POLL_BATCH) {
      if (ctx.stopped || Date.now() >= ctx.deadline) return;
      await Promise.all(saving.slice(i, i + POLL_BATCH).map((file) => settleSaveJob(ctx, file)));
    }
    ctx.savingInFlight = await countFiles(ctx.importId, ["saving"]);
    if (ctx.savingInFlight === 0 && ctx.lanesActive === 0) return;
    await sleep(POLL_EVERY_MS);
  }
}

async function settleSaveJob(ctx: RunCtx, file: MediaImportFile): Promise<void> {
  const backToPending = (error: string) =>
    db
      .update(mediaImportFiles)
      .set({ status: "pending", dropboxJobId: null, jobStartedAt: null, error: error.slice(0, 500), updatedAt: new Date() })
      .where(and(eq(mediaImportFiles.id, file.id), eq(mediaImportFiles.status, "saving")));
  if (!file.dropboxJobId) {
    await backToPending("No Dropbox job id");
    return;
  }
  try {
    const result = await checkSaveUrlJob(file.dropboxJobId);
    if (result.status === "in_progress") {
      if (file.jobStartedAt && Date.now() - file.jobStartedAt.getTime() > SAVE_URL_GIVE_UP_MS) {
        console.error(`media import: save_url for ${file.targetPath} never finished; streaming`);
        await backToPending("Dropbox never finished fetching it");
      }
      return;
    }
    if (result.status === "complete") {
      await markFileDone(ctx, file, result.size);
      return;
    }
    // Dropbox couldn't fetch it; a lane streams it on the next claim.
    console.error(`media import: save_url for ${file.targetPath} failed (${result.error}); streaming`);
    await backToPending(result.error);
  } catch (err) {
    // A poll failure is transient; leave the job for the next round.
    console.error("media import: save_url poll failed", err);
  }
}

/** The cron's entry point: queued/stale imports, a few at once, until the function's budget runs out. */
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
  let next = 0;
  const worker = async () => {
    while (next < rows.length && Date.now() < deadline - CLAIM_CUTOFF_MS) {
      const result = await runMediaImport(rows[next++].id, { deadline });
      if (result.state !== "busy") processed++;
    }
  };
  await Promise.all(Array.from({ length: Math.min(IMPORTS_AT_ONCE, rows.length) }, worker));
  return { processed, more: next < rows.length };
}

/**
 * One file done (either streamed through us or fetched by Dropbox's
 * save_url): mark it, bump the import and the booking's upload batch. Only
 * counts once, however many times it's called for the same file.
 */
async function markFileDone(ctx: RunCtx, file: MediaImportFile, size: number): Promise<void> {
  const [marked] = await db
    .update(mediaImportFiles)
    .set({
      status: "done",
      size,
      error: null,
      dropboxJobId: null,
      uploadSessionId: null,
      uploadedBytes: size,
      updatedAt: new Date(),
    })
    .where(and(eq(mediaImportFiles.id, file.id), inArray(mediaImportFiles.status, ["uploading", "saving"])))
    .returning({ id: mediaImportFiles.id });
  if (!marked) return;
  await db
    .update(mediaImports)
    .set({
      filesDone: sql`${mediaImports.filesDone} + 1`,
      bytesDone: sql`${mediaImports.bytesDone} + ${size}`,
      lastActivityAt: new Date(),
    })
    .where(eq(mediaImports.id, ctx.importId));
  if (ctx.batchId) {
    await recordUploadProgress(ctx.row, ctx.batchId, { doneFiles: 1, doneBytes: size, recovered: 0, failed: [] }, new Headers());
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

function openSource(imp: MediaImport, sourceRef: string, start: number, signal: AbortSignal): Promise<Response> {
  return imp.kind === "dropbox"
    ? openSharedLinkFile(imp.sourceUrl, sourceRef || null, { start, signal }).then((s) => s.response)
    : openGoogleDriveFile(sourceRef, { start, signal }).then((s) => s.response);
}

/** The source honoured a resume request: 206 starting exactly at `offset`. */
function resumedAt(response: Response, offset: number): boolean {
  if (response.status !== 206) return false;
  const match = /^bytes (\d+)-/i.exec(response.headers.get("content-range") ?? "");
  return !!match && Number(match[1]) === offset;
}

/**
 * Streams one file: source → this function → a Dropbox upload session, 8 MiB
 * at a time. The session id and offset are saved after every chunk (which is
 * also the file's heartbeat), so the next try picks up where this one stopped
 * when the source supports ranges. Gives up on a source that goes quiet.
 * Returns the bytes that landed.
 */
async function copyOneFile(ctx: RunCtx, file: MediaImportFile): Promise<number> {
  const target = `${ctx.folder}/${file.targetPath}`;
  let sessionId = file.uploadSessionId;
  let offset = sessionId ? file.uploadedBytes : 0;
  let appended = false;

  const controller = new AbortController();
  let idle: ReturnType<typeof setTimeout> | undefined;
  const touch = () => {
    clearTimeout(idle);
    idle = setTimeout(() => controller.abort(new Error("The source stopped sending data")), READ_IDLE_MS);
  };
  const saveProgress = () =>
    db
      .update(mediaImportFiles)
      .set({ uploadSessionId: sessionId, uploadedBytes: offset, updatedAt: new Date() })
      .where(eq(mediaImportFiles.id, file.id));

  touch();
  try {
    let response = await openSource(ctx.imp, file.sourceRef, offset, controller.signal);
    if (offset > 0 && !resumedAt(response, offset)) {
      // The source sent the whole file instead (or something else): start over.
      if (response.status !== 200) {
        await response.body?.cancel().catch(() => {});
        response = await openSource(ctx.imp, file.sourceRef, 0, controller.signal);
      }
      sessionId = null;
      offset = 0;
    }
    const body = response.body;
    if (!body) throw new Error("The source returned no file data");

    try {
      let pending: Uint8Array | null = null;
      for await (const chunk of readChunks(body, CHUNK_BYTES, touch)) {
        if (pending) {
          if (!sessionId) sessionId = await uploadSessionStart();
          await uploadSessionAppendSequential(sessionId, offset, false, pending);
          offset += pending.byteLength;
          appended = true;
          touch();
          await saveProgress();
          if (ctx.stopped || Date.now() >= ctx.deadline) throw new HandoffError("Out of time");
        }
        pending = chunk;
      }
      if (!pending) {
        if (!sessionId) return (await uploadEmptyFile(target)).size;
        return (await uploadSessionFinish(sessionId, offset, target)).size;
      }
      if (!sessionId) sessionId = await uploadSessionStart();
      await uploadSessionAppendSequential(sessionId, offset, true, pending);
      offset += pending.byteLength;
      appended = true;
      touch();
      return (await uploadSessionFinish(sessionId, offset, target)).size;
    } catch (err) {
      await body.cancel().catch(() => {});
      throw err;
    }
  } catch (err) {
    // A dead session, or a resume that went nowhere (e.g. the source refused
    // the range): the next try starts the file from the beginning.
    if (err instanceof UploadSessionRestartError || (file.uploadSessionId && !appended && !(err instanceof HandoffError))) {
      await db
        .update(mediaImportFiles)
        .set({ uploadSessionId: null, uploadedBytes: 0 })
        .where(eq(mediaImportFiles.id, file.id));
    }
    throw err;
  } finally {
    clearTimeout(idle);
  }
}

/** Split a web stream into upload-sized byte arrays without buffering the whole file. */
async function* readChunks(
  body: ReadableStream<Uint8Array>,
  size: number,
  onData: () => void
): AsyncGenerator<Uint8Array> {
  const reader = body.getReader();
  let buffer = new Uint8Array(size);
  let used = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value) continue;
      onData();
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
