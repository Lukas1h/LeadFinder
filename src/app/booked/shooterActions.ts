"use server";

/**
 * The Booked page's shooter actions — thin wrappers around lib/shooters, which
 * owns the writes (and their revalidation) so the phone API and the MCP tools
 * log a payment exactly the way the web does.
 */

import { listEditors, listShooters, setBookingEditor, setBookingShooter, setEditorPaid, setShooterPaid, type ShooterOption } from "@/lib/shooters";
import { desc, eq } from "drizzle-orm";
import { db } from "@/db";
import { bookings, mediaImports } from "@/db/schema";
import { dropboxWebUrl } from "@/lib/dropbox";
import { getOrCreateBookingUploadLink, loadUploadStatus, parseMediaShareLink, uploadPageUrl, type BookingUploadStatus, type MediaShareLinkKind } from "@/lib/mediaUploads";

/** Attaches a shooter (and pay, and phone) to a booking; a null / blank name clears it. */
export async function saveBookingShooter(
  bookingId: string,
  input: { name: string; pay: number | null; phone?: string | null } | null
): Promise<{ error?: string }> {
  return setBookingShooter(bookingId, input);
}

/** The photo editor on this job: name and cost (null cost = the default for the shooter's style). */
export async function saveBookingEditor(
  bookingId: string,
  input: { name?: string | null; cost?: number | null }
): Promise<{ error?: string }> {
  return setBookingEditor(bookingId, input);
}

/** "Paid" for the editor: logs (or removes) their cost as a Subcontractors expense on the job. */
export async function markEditorPaid(bookingId: string, paid: boolean): Promise<{ error?: string }> {
  // Undo also clears a Pixlmob-balance payment.
  return setEditorPaid(bookingId, paid);
}

/** Editors named on past bookings, for the picker. */
export async function getEditors(): Promise<string[]> {
  return listEditors();
}

/** "Paid <name>": logs (or removes) the pay as a Subcontractors expense on the job. */
export async function markShooterPaid(bookingId: string, paid: boolean): Promise<{ error?: string }> {
  return setShooterPaid(bookingId, paid);
}

/** Every shooter on file, for the booking form's picker — phone and rate card
 * included, so picking one can prefill its number and this job's pay. */
export async function getShooters(): Promise<ShooterOption[]> {
  return listShooters();
}

/**
 * The job's Dropbox upload folder link — made on first use — plus the text to
 * send the shooter (see src/lib/mediaUploads.ts). Never re-made once stored,
 * so a link already texted keeps working.
 */
export async function getBookingUploadLink(
  bookingId: string
): Promise<{ url?: string; text?: string; error?: string }> {
  return getOrCreateBookingUploadLink(bookingId);
}

/**
 * What the booking dialog shows under the shooter: the upload page link (if
 * made), the Dropbox folder, a Dropbox/Drive link the shooter pasted instead
 * of uploading, and whether the shooter has opened it, is uploading, stalled
 * or finished. Read live each time the dialog opens.
 */
export async function getBookingUploadStatus(bookingId: string): Promise<{
  url: string | null;
  dropboxUrl: string | null;
  mediaShareLink: string | null;
  mediaShareLinkAt: string | null;
  mediaShareKind: MediaShareLinkKind | null;
  mediaImport: {
    status: "queued" | "importing" | "done" | "error" | "cancelled";
    filesDone: number;
    filesTotal: number;
    filesFailed: number;
  } | null;
  status: BookingUploadStatus;
}> {
  const [[row], [imp], status] = await Promise.all([
    db
      .select({
        token: bookings.uploadToken,
        path: bookings.dropboxUploadPath,
        mediaShareLink: bookings.mediaShareLink,
        mediaShareLinkAt: bookings.mediaShareLinkAt,
      })
      .from(bookings)
      .where(eq(bookings.id, bookingId)),
    db
      .select({
        status: mediaImports.status,
        filesDone: mediaImports.filesDone,
        filesTotal: mediaImports.filesTotal,
        filesFailed: mediaImports.filesFailed,
      })
      .from(mediaImports)
      .where(eq(mediaImports.bookingId, bookingId))
      .orderBy(desc(mediaImports.createdAt))
      .limit(1),
    loadUploadStatus(bookingId),
  ]);
  return {
    url: row?.token ? uploadPageUrl(row.token) : null,
    dropboxUrl: row?.path ? dropboxWebUrl(row.path) : null,
    mediaShareLink: row?.mediaShareLink ?? null,
    mediaShareLinkAt: row?.mediaShareLinkAt?.toISOString() ?? null,
    mediaShareKind: row?.mediaShareLink ? (parseMediaShareLink(row.mediaShareLink)?.kind ?? null) : null,
    mediaImport: imp ?? null,
    status,
  };
}
