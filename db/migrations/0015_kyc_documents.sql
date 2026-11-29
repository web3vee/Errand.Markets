-- Identity documents each market accepts for Runner verification (was implied by the KYC provider:
-- Dojah → NIN; otherwise ID card, passport or driver's licence). Backfilled to that same behaviour.
ALTER TABLE "markets" ADD COLUMN "kyc_documents" text[];--> statement-breakpoint
UPDATE "markets" SET "kyc_documents" = CASE "kyc_provider"
  WHEN 'dojah' THEN ARRAY['nin']
  ELSE ARRAY['national_id', 'passport', 'drivers_licence'] END;--> statement-breakpoint
ALTER TABLE "markets" ALTER COLUMN "kyc_documents" SET NOT NULL;--> statement-breakpoint
ALTER TABLE "markets" ADD CONSTRAINT "markets_kyc_documents_nonempty" CHECK (cardinality("markets"."kyc_documents") >= 1);
