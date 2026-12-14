CREATE TABLE "favourite_runners" (
	"customer_id" uuid NOT NULL,
	"runner_id" uuid NOT NULL,
	"market_id" uuid NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "favourite_runners_customer_id_runner_id_pk" PRIMARY KEY("customer_id","runner_id")
);
--> statement-breakpoint
ALTER TABLE "errands" ADD COLUMN "reserved_for" uuid;--> statement-breakpoint
ALTER TABLE "errands" ADD COLUMN "reserved_until" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "errands" ADD COLUMN "reservation_ended_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "favourite_runners" ADD CONSTRAINT "favourite_runners_customer_id_users_id_fk" FOREIGN KEY ("customer_id") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "favourite_runners" ADD CONSTRAINT "favourite_runners_runner_id_users_id_fk" FOREIGN KEY ("runner_id") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "favourite_runners" ADD CONSTRAINT "favourite_runners_market_id_markets_id_fk" FOREIGN KEY ("market_id") REFERENCES "public"."markets"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "favourite_runners_runner" ON "favourite_runners" USING btree ("runner_id");--> statement-breakpoint
ALTER TABLE "errands" ADD CONSTRAINT "errands_reserved_for_users_id_fk" FOREIGN KEY ("reserved_for") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "errands_reserved_for" ON "errands" USING btree ("reserved_for") WHERE reserved_for is not null;