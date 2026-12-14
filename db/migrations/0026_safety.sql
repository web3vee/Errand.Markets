CREATE TYPE "public"."safety_alert_kind" AS ENUM('sos', 'missed_check_in');--> statement-breakpoint
CREATE TYPE "public"."safety_alert_status" AS ENUM('open', 'acknowledged', 'resolved');--> statement-breakpoint
CREATE TABLE "errand_locations" (
	"id" bigserial PRIMARY KEY NOT NULL,
	"market_id" uuid NOT NULL,
	"errand_id" uuid NOT NULL,
	"runner_id" uuid NOT NULL,
	"lat" numeric(9, 6) NOT NULL,
	"lng" numeric(9, 6) NOT NULL,
	"accuracy_m" integer,
	"recorded_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "handover_codes" (
	"errand_id" uuid PRIMARY KEY NOT NULL,
	"market_id" uuid NOT NULL,
	"code" text NOT NULL,
	"attempts" smallint DEFAULT 0 NOT NULL,
	"verified_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "safety_alerts" (
	"id" uuid PRIMARY KEY NOT NULL,
	"market_id" uuid NOT NULL,
	"errand_id" uuid NOT NULL,
	"kind" "safety_alert_kind" NOT NULL,
	"raised_by" uuid,
	"raised_role" "party_role",
	"lat" numeric(9, 6),
	"lng" numeric(9, 6),
	"note" text,
	"status" "safety_alert_status" DEFAULT 'open' NOT NULL,
	"contact_notified_at" timestamp with time zone,
	"acknowledged_by" uuid,
	"acknowledged_at" timestamp with time zone,
	"resolved_by" uuid,
	"resolved_at" timestamp with time zone,
	"resolution_note" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "markets" ADD COLUMN "emergency_numbers" text[] DEFAULT '{}'::text[] NOT NULL;--> statement-breakpoint
ALTER TABLE "errands" ADD COLUMN "check_in_due_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "errands" ADD COLUMN "check_in_prompted_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "errand_locations" ADD CONSTRAINT "errand_locations_market_id_markets_id_fk" FOREIGN KEY ("market_id") REFERENCES "public"."markets"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "errand_locations" ADD CONSTRAINT "errand_locations_errand_id_errands_id_fk" FOREIGN KEY ("errand_id") REFERENCES "public"."errands"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "errand_locations" ADD CONSTRAINT "errand_locations_runner_id_users_id_fk" FOREIGN KEY ("runner_id") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "handover_codes" ADD CONSTRAINT "handover_codes_errand_id_errands_id_fk" FOREIGN KEY ("errand_id") REFERENCES "public"."errands"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "handover_codes" ADD CONSTRAINT "handover_codes_market_id_markets_id_fk" FOREIGN KEY ("market_id") REFERENCES "public"."markets"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "safety_alerts" ADD CONSTRAINT "safety_alerts_market_id_markets_id_fk" FOREIGN KEY ("market_id") REFERENCES "public"."markets"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "safety_alerts" ADD CONSTRAINT "safety_alerts_errand_id_errands_id_fk" FOREIGN KEY ("errand_id") REFERENCES "public"."errands"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "safety_alerts" ADD CONSTRAINT "safety_alerts_raised_by_users_id_fk" FOREIGN KEY ("raised_by") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "safety_alerts" ADD CONSTRAINT "safety_alerts_acknowledged_by_users_id_fk" FOREIGN KEY ("acknowledged_by") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "safety_alerts" ADD CONSTRAINT "safety_alerts_resolved_by_users_id_fk" FOREIGN KEY ("resolved_by") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "errand_locations_errand" ON "errand_locations" USING btree ("errand_id","recorded_at");--> statement-breakpoint
CREATE INDEX "errand_locations_recorded" ON "errand_locations" USING btree ("recorded_at");--> statement-breakpoint
CREATE INDEX "safety_alerts_market_status" ON "safety_alerts" USING btree ("market_id","status","created_at");--> statement-breakpoint
CREATE INDEX "safety_alerts_errand" ON "safety_alerts" USING btree ("errand_id");--> statement-breakpoint
CREATE UNIQUE INDEX "safety_alerts_one_open_sos" ON "safety_alerts" USING btree ("errand_id","raised_by") WHERE kind = 'sos' and status <> 'resolved';--> statement-breakpoint
CREATE UNIQUE INDEX "safety_alerts_one_open_system" ON "safety_alerts" USING btree ("errand_id","kind") WHERE raised_by is null and status <> 'resolved';