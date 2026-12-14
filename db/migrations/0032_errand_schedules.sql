CREATE TYPE "public"."schedule_status" AS ENUM('active', 'paused', 'ended');--> statement-breakpoint
CREATE TABLE "errand_schedules" (
	"id" uuid PRIMARY KEY NOT NULL,
	"market_id" uuid NOT NULL,
	"customer_id" uuid NOT NULL,
	"business_account_id" uuid,
	"title" text NOT NULL,
	"template" jsonb NOT NULL,
	"kind" text NOT NULL,
	"weekdays" smallint[],
	"local_time" char(5),
	"until_date" text,
	"first_run_at" timestamp with time zone NOT NULL,
	"next_run_at" timestamp with time zone,
	"status" "schedule_status" DEFAULT 'active' NOT NULL,
	"reminded_for" timestamp with time zone,
	"runs" integer DEFAULT 0 NOT NULL,
	"last_run_at" timestamp with time zone,
	"last_errand_id" uuid,
	"last_skip_reason" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "errands" ADD COLUMN "schedule_id" uuid;--> statement-breakpoint
ALTER TABLE "errand_schedules" ADD CONSTRAINT "errand_schedules_market_id_markets_id_fk" FOREIGN KEY ("market_id") REFERENCES "public"."markets"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "errand_schedules" ADD CONSTRAINT "errand_schedules_customer_id_users_id_fk" FOREIGN KEY ("customer_id") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "errand_schedules" ADD CONSTRAINT "errand_schedules_business_account_id_business_accounts_id_fk" FOREIGN KEY ("business_account_id") REFERENCES "public"."business_accounts"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "errand_schedules_customer" ON "errand_schedules" USING btree ("customer_id","created_at");--> statement-breakpoint
CREATE INDEX "errand_schedules_due" ON "errand_schedules" USING btree ("next_run_at") WHERE status = 'active';