-- Reports review: system-filed reports, resolution bookkeeping, integrity.
-- Clients still only read reports (their own, or as support staff); writes run server-side.

alter table public.reports add constraint reports_source check (source in ('user', 'system'));
--> statement-breakpoint
-- A person files a user report; the system files a system report (no reporter).
alter table public.reports add constraint reports_reporter_matches_source check ((source = 'system') = (reporter_id is null));
--> statement-breakpoint
-- Resolved reports record who resolved them and when; open ones don't.
alter table public.reports add constraint reports_resolution check (
  (status::text = 'open') = (resolved_at is null) and (resolved_at is null) = (resolved_by is null)
);
