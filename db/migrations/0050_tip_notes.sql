ALTER TYPE "public"."tip_status" ADD VALUE 'refunded';--> statement-breakpoint
ALTER TABLE "errand_tips" ADD COLUMN "note" text;