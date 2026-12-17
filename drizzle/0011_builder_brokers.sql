-- Aggressive builder filtering into Unlikely matches (2026-12-17):
-- - `listings.unlikely_reason`: which unlikely rule(s) fired, written by
--   refreshLeadSections (src/lib/leadSections.ts) alongside lead_section.
--   Null when the listing is not unlikely. Backfilled by
--   scripts/builder-filter-audit.mts --write, like lead_section.
-- - `builder_brokers`: the editable builder/corporate brokerage list
--   (Settings page; src/lib/builderBrokers.ts). One row per name,
--   `normalized_name` unique (case/punctuation stripped, so the SEKISUI
--   HOUSE PNW, INC. / INC spellings are one entry). kind: builder |
--   corporate (Opendoor/Redfin — not builders, but no agent to win).
-- The seed rows below mirror DEFAULT_BUILDER_BROKERS /
-- DEFAULT_CORPORATE_BROKERS in src/lib/builderBrokers.ts; keep the two in
-- step (scripts/seed-builder-brokers.mts re-applies the code defaults
-- idempotently; rows edited in Settings are never overwritten by it).
ALTER TABLE "listings" ADD COLUMN IF NOT EXISTS "unlikely_reason" text;

CREATE TABLE IF NOT EXISTS "builder_brokers" (
  "id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  "name" text NOT NULL,
  "normalized_name" text NOT NULL CONSTRAINT "builder_brokers_normalized_name_unique" UNIQUE,
  "kind" text NOT NULL DEFAULT 'builder',
  "active" boolean NOT NULL DEFAULT true,
  "notes" text,
  "created_at" timestamp with time zone NOT NULL DEFAULT now(),
  "updated_at" timestamp with time zone NOT NULL DEFAULT now()
);

INSERT INTO "builder_brokers" ("name", "normalized_name", "kind") VALUES
  ('Lennar', 'lennar', 'builder'),
  ('Sekisui House', 'sekisui house', 'builder'),
  ('D.R. Horton', 'd r horton', 'builder'),
  ('Pulte', 'pulte', 'builder'),
  ('Del Webb', 'del webb', 'builder'),
  ('Toll Brothers', 'toll brothers', 'builder'),
  ('KB Home', 'kb home', 'builder'),
  ('Weekley', 'weekley', 'builder'),
  ('Taylor Morrison', 'taylor morrison', 'builder'),
  ('Richmond American', 'richmond american', 'builder'),
  ('Meritage', 'meritage', 'builder'),
  ('Century Communities', 'century communities', 'builder'),
  ('Tri Pointe', 'tri pointe', 'builder'),
  ('K. Hovnanian', 'k hovnanian', 'builder'),
  ('Beazer', 'beazer', 'builder'),
  ('Hayden Homes', 'hayden homes', 'builder'),
  ('Pahlisch', 'pahlisch', 'builder'),
  ('Risewell', 'risewell', 'builder'),
  ('Pacific Lifestyle Homes', 'pacific lifestyle homes', 'builder'),
  ('KDA Homes', 'kda homes', 'builder'),
  ('Legend Homes', 'legend homes', 'builder'),
  ('Adair Homes', 'adair homes', 'builder'),
  ('Woodbridge Homes', 'woodbridge homes', 'builder'),
  ('Stonebridge Homes', 'stonebridge homes', 'builder'),
  ('Dream Finders Homes', 'dream finders homes', 'builder'),
  ('LGI Homes', 'lgi homes', 'builder'),
  ('Woodside Homes', 'woodside homes', 'builder'),
  ('Brookfield Residential', 'brookfield residential', 'builder'),
  ('Holt Homes', 'holt homes', 'builder'),
  ('Ichijo', 'ichijo', 'builder'),
  ('Fowler Homes', 'fowler homes', 'builder'),
  ('Elliott Homes', 'elliott homes', 'builder'),
  ('Hearthstone Homes', 'hearthstone homes', 'builder'),
  ('Songbird Homes', 'songbird homes', 'builder'),
  ('JMC Homes', 'jmc homes', 'builder'),
  ('New Tradition', 'new tradition', 'builder'),
  ('Legacy Homes', 'legacy homes', 'builder'),
  ('Forrest Ridge Homes', 'forrest ridge homes', 'builder'),
  ('Sage Built', 'sage built', 'builder'),
  ('Noyes Development', 'noyes development', 'builder'),
  ('Cresleigh Homes', 'cresleigh homes', 'builder'),
  ('Discovery Homes', 'discovery homes', 'builder'),
  ('Anthem Properties', 'anthem properties', 'builder'),
  ('Trumark', 'trumark', 'builder'),
  ('Opendoor', 'opendoor', 'corporate'),
  ('Redfin', 'redfin', 'corporate')
ON CONFLICT ("normalized_name") DO NOTHING;
