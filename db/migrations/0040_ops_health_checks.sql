CREATE TABLE "ops_health_checks" (
	"market_id" uuid NOT NULL,
	"day" text NOT NULL,
	"alerts" jsonb NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "ops_health_checks_market_id_day_pk" PRIMARY KEY("market_id","day")
);
--> statement-breakpoint
ALTER TABLE "ops_health_checks" ADD CONSTRAINT "ops_health_checks_market_id_markets_id_fk" FOREIGN KEY ("market_id") REFERENCES "public"."markets"("id") ON DELETE no action ON UPDATE no action;