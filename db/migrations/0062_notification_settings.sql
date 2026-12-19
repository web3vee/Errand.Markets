CREATE TABLE "errand_mutes" (
	"user_id" uuid NOT NULL,
	"errand_id" uuid NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "errand_mutes_user_id_errand_id_pk" PRIMARY KEY("user_id","errand_id")
);
--> statement-breakpoint
ALTER TABLE "notification_preferences" ADD COLUMN "email_on" text[] DEFAULT '{}'::text[] NOT NULL;--> statement-breakpoint
ALTER TABLE "notification_preferences" ADD COLUMN "summary_on" text[] DEFAULT '{}'::text[] NOT NULL;--> statement-breakpoint
ALTER TABLE "errand_mutes" ADD CONSTRAINT "errand_mutes_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "errand_mutes" ADD CONSTRAINT "errand_mutes_errand_id_errands_id_fk" FOREIGN KEY ("errand_id") REFERENCES "public"."errands"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "errand_mutes_errand_idx" ON "errand_mutes" USING btree ("errand_id");