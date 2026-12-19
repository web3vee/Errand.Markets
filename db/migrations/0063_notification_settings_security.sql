-- Notification settings (docs/architecture/21): email by category, the daily summary, muted errands.

-- Email can be asked for in the switchable categories, except new errands near a Runner (too many).
alter table public.notification_preferences add constraint notification_preferences_email_on check (
  email_on <@ array['errands', 'messages', 'scheduled', 'team']::text[]
);
--> statement-breakpoint
-- The daily summary covers switchable categories, except messages (someone is waiting) and new
-- errands near a Runner (they have their own summary, jobs_mode).
alter table public.notification_preferences add constraint notification_preferences_summary_on check (
  summary_on <@ array['errands', 'scheduled', 'team']::text[]
);
--> statement-breakpoint
-- Muted errands: private to their owner, written only by the server.
revoke all on public.errand_mutes from anon, authenticated;
--> statement-breakpoint
grant select on public.errand_mutes to authenticated;
--> statement-breakpoint
alter table public.errand_mutes enable row level security;
--> statement-breakpoint
create policy errand_mutes_read on public.errand_mutes for select to authenticated using (user_id = auth.uid());
