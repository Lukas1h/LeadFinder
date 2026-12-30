/**
 * Drizzle (Neon HTTP) persistence for youtube_uploads. Every call is one
 * standalone statement — neon-http has no interactive transactions — so
 * claimDue is an atomic UPDATE ... WHERE id IN (SELECT ... FOR UPDATE SKIP
 * LOCKED) RETURNING *.
 */
import { and, asc, eq, gte, inArray, isNotNull, isNull, lt, lte, ne, or, sql } from "drizzle-orm";
import { db } from "@/db";
import { bookings, listings, youtubeUploads } from "@/db/schema";
import type { UploadStore } from "./types";

const SIXTY_DAYS_MS = 60 * 24 * 60 * 60 * 1000;

export const drizzleUploadStore: UploadStore = {
  async listForBooking(bookingId) {
    return db
      .select()
      .from(youtubeUploads)
      .where(eq(youtubeUploads.bookingId, bookingId))
      .orderBy(asc(youtubeUploads.createdAt));
  },

  async insertPending(row) {
    const [inserted] = await db
      .insert(youtubeUploads)
      .values({
        bookingId: row.bookingId,
        dropboxFileId: row.dropboxFileId,
        contentHash: row.contentHash,
        fileName: row.fileName,
        sizeBytes: row.sizeBytes,
        nextAttemptAt: row.nextAttemptAt,
      })
      .onConflictDoNothing()
      .returning();
    return inserted ?? null;
  },

  async claimDue(now, leaseUntil, limit) {
    const due = db
      .select({ id: youtubeUploads.id })
      .from(youtubeUploads)
      .where(
        and(
          inArray(youtubeUploads.status, ["pending", "uploading"]),
          or(isNull(youtubeUploads.nextAttemptAt), lte(youtubeUploads.nextAttemptAt, now)),
          or(isNull(youtubeUploads.leaseUntil), lt(youtubeUploads.leaseUntil, now))
        )
      )
      .orderBy(asc(youtubeUploads.createdAt))
      .limit(limit)
      .for("update", { skipLocked: true });
    return db
      .update(youtubeUploads)
      .set({ leaseUntil, updatedAt: sql`now()` })
      .where(inArray(youtubeUploads.id, due))
      .returning();
  },

  async update(id, patch) {
    const [row] = await db
      .update(youtubeUploads)
      .set({ ...patch, updatedAt: new Date() })
      .where(eq(youtubeUploads.id, id))
      .returning();
    if (!row) throw new Error(`youtube_uploads row not found: ${id}`);
    return row;
  },

  async get(id) {
    const [row] = await db.select().from(youtubeUploads).where(eq(youtubeUploads.id, id)).limit(1);
    return row ?? null;
  },

  async privacyMismatches(checkedBefore, limit) {
    return db
      .select()
      .from(youtubeUploads)
      .where(
        and(
          eq(youtubeUploads.status, "uploaded"),
          isNotNull(youtubeUploads.youtubeVideoId),
          eq(youtubeUploads.manual, false),
          isNotNull(youtubeUploads.requestedPrivacy),
          // Deleted on YouTube: nothing left to fix, don't keep asking.
          or(isNull(youtubeUploads.errorKind), ne(youtubeUploads.errorKind, "missing")),
          or(
            isNull(youtubeUploads.youtubePrivacy),
            ne(youtubeUploads.youtubePrivacy, youtubeUploads.requestedPrivacy)
          ),
          or(
            isNull(youtubeUploads.privacyCheckedAt),
            lt(youtubeUploads.privacyCheckedAt, checkedBefore)
          )
        )
      )
      .orderBy(asc(youtubeUploads.createdAt))
      .limit(limit);
  },

  async booking(bookingId) {
    const [row] = await db
      .select({
        id: bookings.id,
        bookingAddress: bookings.address,
        bookingCity: bookings.city,
        bookingState: bookings.state,
        listingAddress: listings.address,
        listingCity: listings.city,
        listingState: listings.state,
        jobDate: bookings.jobDate,
        dropboxFolderLink: bookings.dropboxFolderLink,
        galleryToken: bookings.galleryToken,
        highlightPhotos: bookings.highlightPhotos,
      })
      .from(bookings)
      .leftJoin(listings, eq(bookings.listingId, listings.id))
      .where(eq(bookings.id, bookingId))
      .limit(1);
    if (!row || !row.galleryToken || !row.dropboxFolderLink) return null;
    return {
      id: row.id,
      address: row.listingAddress ?? row.bookingAddress ?? "",
      city: row.listingCity ?? row.bookingCity ?? null,
      state: row.listingState ?? row.bookingState ?? null,
      jobDate: row.jobDate,
      dropboxFolderLink: row.dropboxFolderLink,
      galleryToken: row.galleryToken,
      highlightPhotos: row.highlightPhotos ?? null,
    };
  },

  async sweepBookingIds(since, now) {
    const cutoff = new Date(now.getTime() - SIXTY_DAYS_MS);
    const rows = await db
      .select({ id: bookings.id })
      .from(bookings)
      .where(
        and(
          isNotNull(bookings.galleryToken),
          isNotNull(bookings.dropboxFolderLink),
          isNotNull(bookings.invoiceSentAt),
          gte(bookings.invoiceSentAt, since),
          gte(bookings.invoiceSentAt, cutoff)
        )
      );
    return rows.map((row) => row.id);
  },
};
