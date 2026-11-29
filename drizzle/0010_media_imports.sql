-- Dropbox/Google Drive links a shooter pastes on their upload page, and the
-- files being copied from them into the job's Dropbox upload folder.
-- src/lib/mediaImport.ts owns the writes; upload_batches is linked for the
-- booking dialog's live progress. Both nullable/parented, so existing
-- bookings and uploads are unaffected.
CREATE TABLE IF NOT EXISTS "media_imports" (
  "id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
  "booking_id" uuid NOT NULL REFERENCES "bookings"("id") ON DELETE CASCADE,
  "batch_id" uuid REFERENCES "upload_batches"("id") ON DELETE SET NULL,
  "source_url" text NOT NULL,
  "kind" text NOT NULL,
  "source_name" text,
  "status" text DEFAULT 'queued' NOT NULL,
  "files_total" integer DEFAULT 0 NOT NULL,
  "files_done" integer DEFAULT 0 NOT NULL,
  "files_failed" integer DEFAULT 0 NOT NULL,
  "files_skipped" integer DEFAULT 0 NOT NULL,
  "bytes_total" bigint DEFAULT 0 NOT NULL,
  "bytes_done" bigint DEFAULT 0 NOT NULL,
  "last_error" text,
  "created_at" timestamp with time zone DEFAULT now() NOT NULL,
  "started_at" timestamp with time zone,
  "finished_at" timestamp with time zone,
  "last_activity_at" timestamp with time zone DEFAULT now() NOT NULL
);

CREATE TABLE IF NOT EXISTS "media_import_files" (
  "id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
  "import_id" uuid NOT NULL REFERENCES "media_imports"("id") ON DELETE CASCADE,
  "source_ref" text NOT NULL,
  "target_path" text NOT NULL,
  "size" bigint,
  "status" text DEFAULT 'pending' NOT NULL,
  "attempts" integer DEFAULT 0 NOT NULL,
  "dropbox_job_id" text,
  "error" text,
  "created_at" timestamp with time zone DEFAULT now() NOT NULL,
  "updated_at" timestamp with time zone DEFAULT now() NOT NULL
);

ALTER TABLE "media_import_files" ADD COLUMN IF NOT EXISTS "dropbox_job_id" text;

CREATE INDEX IF NOT EXISTS "media_imports_booking_idx" ON "media_imports" ("booking_id", "created_at");
CREATE INDEX IF NOT EXISTS "media_imports_status_idx" ON "media_imports" ("status");
CREATE INDEX IF NOT EXISTS "media_import_files_import_status_idx" ON "media_import_files" ("import_id", "status");

-- Resumable streamed copies and a cap on save_url jobs that never finish (2026-11-28).
ALTER TABLE "media_import_files" ADD COLUMN IF NOT EXISTS "job_started_at" timestamp with time zone;
ALTER TABLE "media_import_files" ADD COLUMN IF NOT EXISTS "upload_session_id" text;
ALTER TABLE "media_import_files" ADD COLUMN IF NOT EXISTS "uploaded_bytes" bigint DEFAULT 0 NOT NULL;
