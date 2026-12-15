CREATE TYPE "public"."tip_status" AS ENUM('pending', 'paid', 'cancelled', 'refunded');--> statement-breakpoint
ALTER TYPE "public"."payment_purpose" ADD VALUE 'tip';--> statement-breakpoint
CREATE TABLE "tips" (
	"id" uuid PRIMARY KEY NOT NULL,
	"market_id" uuid NOT NULL,
	"errand_id" uuid NOT NULL,
	"customer_id" uuid NOT NULL,
	"runner_id" uuid NOT NULL,
	"amount_minor" bigint NOT NULL,
	"currency" char(3) NOT NULL,
	"note" text,
	"status" "tip_status" DEFAULT 'pending' NOT NULL,
	"payment_intent_id" uuid,
	"paid_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "markets" ADD COLUMN "tip_settings" jsonb;--> statement-breakpoint
ALTER TABLE "tips" ADD CONSTRAINT "tips_market_id_markets_id_fk" FOREIGN KEY ("market_id") REFERENCES "public"."markets"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "tips" ADD CONSTRAINT "tips_errand_id_errands_id_fk" FOREIGN KEY ("errand_id") REFERENCES "public"."errands"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "tips" ADD CONSTRAINT "tips_customer_id_users_id_fk" FOREIGN KEY ("customer_id") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "tips" ADD CONSTRAINT "tips_runner_id_users_id_fk" FOREIGN KEY ("runner_id") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "tips" ADD CONSTRAINT "tips_payment_intent_id_payment_intents_id_fk" FOREIGN KEY ("payment_intent_id") REFERENCES "public"."payment_intents"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "tips_runner" ON "tips" USING btree ("runner_id","paid_at");--> statement-breakpoint
CREATE INDEX "tips_payment_intent" ON "tips" USING btree ("payment_intent_id");--> statement-breakpoint
CREATE UNIQUE INDEX "tips_one_live_per_errand" ON "tips" USING btree ("errand_id") WHERE status in ('pending', 'paid');