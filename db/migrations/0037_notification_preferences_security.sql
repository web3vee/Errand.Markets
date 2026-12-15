-- Notification settings (docs/architecture/21): private to their owner, written only by the server.

revoke all on public.notification_preferences from anon, authenticated;
--> statement-breakpoint
grant select on public.notification_preferences to authenticated;
--> statement-breakpoint
alter table public.notification_preferences enable row level security;
--> statement-breakpoint
create policy notification_preferences_read on public.notification_preferences for select to authenticated using (user_id = auth.uid());
--> statement-breakpoint
-- Payments, disputes, safety and account messages can't be switched off.
alter table public.notification_preferences add constraint notification_preferences_categories check (
  push_off <@ array['errands', 'messages', 'jobs', 'scheduled', 'team']::text[]
  and sms_off <@ array['errands', 'messages', 'jobs', 'scheduled', 'team']::text[]
);
--> statement-breakpoint
alter table public.notification_preferences add constraint notification_preferences_quiet check (
  (quiet_start is null) = (quiet_end is null)
  and (quiet_start is null or (quiet_start ~ '^([01][0-9]|2[0-3]):[0-5][0-9]$' and quiet_end ~ '^([01][0-9]|2[0-3]):[0-5][0-9]$' and quiet_start <> quiet_end))
);
--> statement-breakpoint
alter table public.notification_preferences add constraint notification_preferences_jobs_mode check (jobs_mode in ('instant', 'digest', 'off'));
