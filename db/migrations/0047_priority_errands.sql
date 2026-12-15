ALTER TABLE "market_fee_schedules" ADD COLUMN "priority_fee_bps" integer;--> statement-breakpoint
-- Priority errands (docs/architecture/26).
alter table public.market_fee_schedules add constraint market_fee_schedules_priority_fee check (priority_fee_bps is null or priority_fee_bps between 1 and 10000);
--> statement-breakpoint
alter table public.errands add constraint errands_priority check (priority in ('standard', 'priority'));
--> statement-breakpoint
-- Offer priority in every market from now on (Q56). Only priority errands pay it, and there are none yet.
update public.market_fee_schedules set priority_fee_bps = 2000 where effective_to is null and priority_fee_bps is null;
