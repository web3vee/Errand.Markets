CREATE TABLE "auth_identities" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"phone_e164" text,
	"email" text,
	"google_uid" text,
	"name" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"last_sign_in_at" timestamp with time zone,
	"erased_at" timestamp with time zone,
	CONSTRAINT "auth_identities_phone_e164_unique" UNIQUE("phone_e164"),
	CONSTRAINT "auth_identities_email_unique" UNIQUE("email"),
	CONSTRAINT "auth_identities_google_uid_unique" UNIQUE("google_uid")
);
--> statement-breakpoint
CREATE TABLE "otp_challenges" (
	"id" uuid PRIMARY KEY NOT NULL,
	"phone" text NOT NULL,
	"code_hash" text NOT NULL,
	"attempts" integer DEFAULT 0 NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	"consumed_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE INDEX "otp_challenges_phone" ON "otp_challenges" USING btree ("phone","created_at");--> statement-breakpoint
-- Sign-in moves off Supabase Auth (docs/architecture/10): identities are ours, in public.auth_identities.
-- Seed one identity per existing account from public.users (the verified phone / Google email we
-- already hold), keeping the same id so every reference stays valid. Deleted accounts get an identity
-- with no contact details.
insert into public.auth_identities (id, phone_e164, email, name, created_at, erased_at)
  select u.id, u.phone_e164, lower(u.email), u.display_name, u.created_at, u.auth_erased_at
  from public.users u
on conflict do nothing;
--> statement-breakpoint
alter table public.users drop constraint if exists users_auth_user_fk;
--> statement-breakpoint
alter table public.users add constraint users_identity_fk foreign key (id) references public.auth_identities (id);
--> statement-breakpoint
-- Server-only tables: no client privileges, RLS on with no policies (default deny).
revoke all on public.auth_identities, public.otp_challenges from anon, authenticated;
--> statement-breakpoint
alter table public.auth_identities enable row level security;
--> statement-breakpoint
alter table public.otp_challenges enable row level security;
--> statement-breakpoint
alter table public.auth_identities add constraint auth_identities_email_lower check (email = lower(email));
