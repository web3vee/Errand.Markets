ALTER TABLE "media" ADD COLUMN "remove_after" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "media" ADD COLUMN "removed_at" timestamp with time zone;--> statement-breakpoint
CREATE INDEX "media_remove_due" ON "media" USING btree ("remove_after") WHERE removed_at is null and remove_after is not null;--> statement-breakpoint
-- A file is only removed after it was scheduled to be (docs/architecture/14).
ALTER TABLE "media" ADD CONSTRAINT "media_removed_after_scheduled" CHECK ("removed_at" IS NULL OR "remove_after" IS NOT NULL);
