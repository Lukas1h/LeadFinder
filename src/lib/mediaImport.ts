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

import { and, asc, eq, inArray, lt, or, sql } from "drizzle-orm";
import { revalidatePath } from "next/cache";
import { db } from "@/db";
import { bookings, mediaImportFiles, mediaImports, uploadBatches, type MediaImport } from "@/db/schema";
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
  listFolderFiles,
  listSharedLinkFiles,
  openSharedLinkFile,
  uploadEmptyFile,
  uploadSessionAppend,
  uploadSessionFinish,
  uploadSessionStart,
} from "./dropbox";
import { listGoogleDriveFiles, openGoogleDriveFile } from "./googleDrive";
import { broadcastPush } from "./push";

/** Give a broken file three tries across runs, then let the batch report it. */
const MAX_ATTEMPTS = 3;
/** A run that hasn't touched its import in this long is gone; another may take over. */
const STALE_IMPORT_MS = 2 * 60 * 1000;
/** A file stuck mid-upload this long is retried from the start. */
const STALE_FILE_MS = 10 * 60 * 1000;
const MAX_FILES = 5000;
const CHUNK_BYTES = 8 * 1024 * 1024;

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

  // Reset files a dead worker left mid-upload, so this run retries them.
  await db
    .update(mediaImportFiles)
    .set({ status: "pending", updatedAt: new Date() })
    .where(
      and(
        eq(mediaImportFiles.importId, importId),
        eq(mediaImportFiles.status, "uploading"),
        lt(mediaImportFiles.updatedAt, new Date(Date.now() - STALE_FILE_MS))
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

    const [next] = await db
      .select()
      .from(mediaImportFiles)
      .where(and(eq(mediaImportFiles.importId, importId), eq(mediaImportFiles.status, "pending")))
      .orderBy(asc(mediaImportFiles.createdAt), asc(mediaImportFiles.id))
      .limit(1);
    if (!next) break;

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
      await db
        .update(mediaImportFiles)
        .set({ status: "done", size, error: null, updatedAt: new Date() })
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

  const [left] = await db
    .select({ n: sql<number>`count(*)::int` })
    .from(mediaImportFiles)
    .where(and(eq(mediaImportFiles.importId, importId), inArray(mediaImportFiles.status, ["pending", "uploading"])));
  if ((left?.n ?? 0) > 0) return { state: "more" };

  await db
    .update(mediaImports)
    .set({ status: "done", finishedAt: new Date(), lastActivityAt: new Date() })
    .where(eq(mediaImports.id, importId));
  if (batchId) await finishUploadBatch(row, batchId, new Headers());
  revalidatePath("/booked");
  return { state: "done" };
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
