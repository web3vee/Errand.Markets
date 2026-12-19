-- Staff alerts (docs/architecture/32): server-only tables. Staff read them through admin pages that check
-- their permission per market; no client role can read or write them.
revoke all on public.staff_alerts from anon, authenticated;
--> statement-breakpoint
revoke all on public.staff_alert_settings from anon, authenticated;
--> statement-breakpoint
revoke all on public.staff_alert_subscriptions from anon, authenticated;
--> statement-breakpoint
alter table public.staff_alerts enable row level security;
--> statement-breakpoint
alter table public.staff_alert_settings enable row level security;
--> statement-breakpoint
alter table public.staff_alert_subscriptions enable row level security;
--> statement-breakpoint
alter table public.staff_alerts add constraint staff_alerts_kind check (kind in
  ('unfilled_errands', 'kyc_waiting', 'disputes_waiting', 'support_waiting', 'refunds_stuck', 'payouts_failed', 'recon_issues', 'setup_failing'));
--> statement-breakpoint
alter table public.staff_alert_settings add constraint staff_alert_settings_kind check (kind in
  ('unfilled_errands', 'kyc_waiting', 'disputes_waiting', 'support_waiting', 'refunds_stuck', 'payouts_failed', 'recon_issues', 'setup_failing'));
--> statement-breakpoint
alter table public.staff_alert_subscriptions add constraint staff_alert_subscriptions_kind check (kind in
  ('unfilled_errands', 'kyc_waiting', 'disputes_waiting', 'support_waiting', 'refunds_stuck', 'payouts_failed', 'recon_issues', 'setup_failing'));
--> statement-breakpoint
alter table public.staff_alerts add constraint staff_alerts_status check (status in ('open', 'resolved'));
--> statement-breakpoint
alter table public.staff_alerts add constraint staff_alerts_resolved_shape check ((status = 'resolved') = (resolved_at is not null));
--> statement-breakpoint
alter table public.staff_alerts add constraint staff_alerts_count check (count >= 0);
--> statement-breakpoint
alter table public.staff_alerts add constraint staff_alerts_ack_shape check ((acknowledged_by is null) = (acknowledged_at is null));
--> statement-breakpoint
alter table public.staff_alerts add constraint staff_alerts_detail check (jsonb_typeof(detail) = 'object');
--> statement-breakpoint
-- Up to 30 days of waiting, and between 1 and 1,000 things.
alter table public.staff_alert_settings add constraint staff_alert_settings_range check (minutes between 0 and 43200 and min_count between 1 and 1000);
--> statement-breakpoint
create or replace function app.enforce_staff_alert_rules() returns trigger language plpgsql security definer set search_path = public as $$
begin
  if new.market_id <> old.market_id or new.kind <> old.kind or new.opened_at <> old.opened_at then
    raise exception 'a staff alert cannot change its market, kind or when it opened' using errcode = 'check_violation';
  end if;
  if old.status = 'resolved' then
    raise exception 'a resolved staff alert is final' using errcode = 'check_violation';
  end if;
  return new;
end $$;
--> statement-breakpoint
create trigger staff_alerts_rules before update on public.staff_alerts for each row execute function app.enforce_staff_alert_rules();
--> statement-breakpoint
create trigger staff_alerts_no_delete before delete on public.staff_alerts for each row execute function app.forbid_change();
