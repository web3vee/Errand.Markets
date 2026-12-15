ALTER TABLE "business_accounts" ADD COLUMN "budget_warned_month" text;--> statement-breakpoint
alter table public.business_accounts add constraint business_accounts_budget_warned_month check (budget_warned_month is null or budget_warned_month ~ '^[0-9]{4}-(0[1-9]|1[0-2])$');
