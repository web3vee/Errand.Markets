CREATE TABLE "price_guide_settings" (
	"market_id" uuid PRIMARY KEY NOT NULL,
	"enabled" boolean NOT NULL,
	"updated_by" uuid NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "price_guide_starts" (
	"market_id" uuid NOT NULL,
	"category_id" uuid NOT NULL,
	"low_minor" bigint NOT NULL,
	"high_minor" bigint NOT NULL,
	"updated_by" uuid NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "price_guide_starts_market_id_category_id_pk" PRIMARY KEY("market_id","category_id"),
	CONSTRAINT "price_guide_starts_range" CHECK ("price_guide_starts"."low_minor" > 0 and "price_guide_starts"."high_minor" >= "price_guide_starts"."low_minor")
);
--> statement-breakpoint
ALTER TABLE "errands" ADD COLUMN "guide_low_minor" bigint;--> statement-breakpoint
ALTER TABLE "errands" ADD COLUMN "guide_high_minor" bigint;--> statement-breakpoint
ALTER TABLE "errands" ADD COLUMN "guide_source" text;--> statement-breakpoint
ALTER TABLE "errands" ADD COLUMN "price_nudged_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "errands" ADD COLUMN "price_nudge_minor" bigint;--> statement-breakpoint
ALTER TABLE "price_guide_settings" ADD CONSTRAINT "price_guide_settings_market_id_markets_id_fk" FOREIGN KEY ("market_id") REFERENCES "public"."markets"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "price_guide_starts" ADD CONSTRAINT "price_guide_starts_market_id_markets_id_fk" FOREIGN KEY ("market_id") REFERENCES "public"."markets"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "price_guide_starts" ADD CONSTRAINT "price_guide_starts_category_id_errand_categories_id_fk" FOREIGN KEY ("category_id") REFERENCES "public"."errand_categories"("id") ON DELETE no action ON UPDATE no action;