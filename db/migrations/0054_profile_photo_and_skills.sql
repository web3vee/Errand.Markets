CREATE TABLE "runner_skills" (
	"user_id" uuid NOT NULL,
	"category_id" uuid NOT NULL,
	CONSTRAINT "runner_skills_user_id_category_id_pk" PRIMARY KEY("user_id","category_id")
);
--> statement-breakpoint
ALTER TABLE "users" ADD COLUMN "avatar_media_id" uuid;--> statement-breakpoint
ALTER TABLE "runner_skills" ADD CONSTRAINT "runner_skills_user_id_runner_profiles_user_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."runner_profiles"("user_id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "runner_skills" ADD CONSTRAINT "runner_skills_category_id_errand_categories_id_fk" FOREIGN KEY ("category_id") REFERENCES "public"."errand_categories"("id") ON DELETE no action ON UPDATE no action;