-- The editor paid from the prepaid Pixlmob balance (Lukas, 2026-11-28). The
-- balance top-ups are the real expenses, so the payment itself never logs one;
-- these columns keep the exact amount charged (cents — Pixlmob bills e.g.
-- $4.02), when it was paid, how ("expense" for the existing Paid button,
-- "balance" for Pixlmob) and the Pixlmob order id it came from. Written by
-- setEditorPaid / POST bookings/{id}/editor-paid via:"balance" (Flambient
-- sends it after ordering) and setBookingEditor; nullable, so every existing
-- booking is unaffected.
ALTER TABLE "bookings" ADD COLUMN IF NOT EXISTS "editor_cost_cents" integer;
ALTER TABLE "bookings" ADD COLUMN IF NOT EXISTS "editor_paid_at" timestamp with time zone;
ALTER TABLE "bookings" ADD COLUMN IF NOT EXISTS "editor_paid_via" text;
ALTER TABLE "bookings" ADD COLUMN IF NOT EXISTS "editor_paid_reference" text;
