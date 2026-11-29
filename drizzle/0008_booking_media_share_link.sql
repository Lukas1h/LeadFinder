-- A Dropbox or Google Drive share link a subcontracted photographer pasted
-- on their upload page instead of uploading the raw files through it.
-- Latest wins; set by submitMediaShareLink in src/lib/mediaUploads.ts and
-- shown in the booking dialog. Nullable, so every existing booking is
-- unaffected.
ALTER TABLE "bookings" ADD COLUMN IF NOT EXISTS "media_share_link" text;
ALTER TABLE "bookings" ADD COLUMN IF NOT EXISTS "media_share_link_at" timestamp with time zone;
