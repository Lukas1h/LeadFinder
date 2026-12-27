-- Instagram DM outreach in LeadFinder (2026-12-27): agent handle for dedupe,
-- idempotency key for synced history rows, and the instagram_dm interaction
-- channel. Safe to rerun.
ALTER TYPE "public"."interaction_channel" ADD VALUE IF NOT EXISTS 'instagram_dm';

ALTER TABLE "public"."agents" ADD COLUMN IF NOT EXISTS "instagram_handle" text;
ALTER TABLE "public"."agent_interactions" ADD COLUMN IF NOT EXISTS "source_key" text;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'agents_instagram_handle_unique'
  ) THEN
    ALTER TABLE "public"."agents"
      ADD CONSTRAINT "agents_instagram_handle_unique" UNIQUE ("instagram_handle");
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'agent_interactions_source_key_unique'
  ) THEN
    ALTER TABLE "public"."agent_interactions"
      ADD CONSTRAINT "agent_interactions_source_key_unique" UNIQUE ("source_key");
  END IF;
END
$$;
