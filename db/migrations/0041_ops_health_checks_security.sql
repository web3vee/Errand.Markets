-- Health alerts to ops (docs/architecture/16, Q33): the daily check's record. Written and read by the
-- server only (the sweep); no client access at all.
revoke all on public.ops_health_checks from anon, authenticated;
--> statement-breakpoint
alter table public.ops_health_checks enable row level security;
--> statement-breakpoint
alter table public.ops_health_checks add constraint ops_health_checks_day check (day ~ '^\d{4}-\d{2}-\d{2}$');
--> statement-breakpoint
alter table public.ops_health_checks add constraint ops_health_checks_alerts check (jsonb_typeof(alerts) = 'array');
--> statement-breakpoint
create trigger ops_health_checks_frozen before update or delete on public.ops_health_checks for each row execute function app.forbid_change();
