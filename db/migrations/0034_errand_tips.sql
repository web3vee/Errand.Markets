CREATE TYPE "public"."tip_status" AS ENUM('pending', 'paid', 'cancelled');--> statement-breakpoint
ALTER TYPE "public"."payment_purpose" ADD VALUE 'tip';--> statement-breakpoint
CREATE TABLE "errand_tips" (
	"id" uuid PRIMARY KEY NOT NULL,
	"market_id" uuid NOT NULL,
	"errand_id" uuid NOT NULL,
	"customer_id" uuid NOT NULL,
	"runner_id" uuid NOT NULL,
	"amount_minor" bigint NOT NULL,
	"currency" char(3) NOT NULL,
	"status" "tip_status" DEFAULT 'pending' NOT NULL,
	"payment_intent_id" uuid,
	"paid_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "market_fee_schedules" ADD COLUMN "tip_max_minor" bigint;--> statement-breakpoint
ALTER TABLE "errand_tips" ADD CONSTRAINT "errand_tips_market_id_markets_id_fk" FOREIGN KEY ("market_id") REFERENCES "public"."markets"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "errand_tips" ADD CONSTRAINT "errand_tips_errand_id_errands_id_fk" FOREIGN KEY ("errand_id") REFERENCES "public"."errands"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "errand_tips" ADD CONSTRAINT "errand_tips_customer_id_users_id_fk" FOREIGN KEY ("customer_id") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "errand_tips" ADD CONSTRAINT "errand_tips_runner_id_users_id_fk" FOREIGN KEY ("runner_id") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "errand_tips" ADD CONSTRAINT "errand_tips_payment_intent_id_payment_intents_id_fk" FOREIGN KEY ("payment_intent_id") REFERENCES "public"."payment_intents"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "errand_tips_one_live" ON "errand_tips" USING btree ("errand_id") WHERE status in ('pending', 'paid');--> statement-breakpoint
CREATE INDEX "errand_tips_runner" ON "errand_tips" USING btree ("runner_id","status");