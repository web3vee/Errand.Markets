-- Scheduled and recurring errands (docs/architecture/19): privileges, RLS and integrity. Clients only
-- read their own schedules; the server writes them and the sweep posts each occurrence.

alter table public.errands add constraint errands_schedule_id_fk foreign key (schedule_id) references public.errand_schedules(id);
--> statement-breakpoint

-- ── Privileges ───────────────────────────────────────────────────────────────────
revoke all on public.errand_schedules from anon, authenticated;
--> statement-breakpoint
grant select on public.errand_schedules to authenticated;
--> statement-breakpoint
alter table public.errand_schedules enable row level security;
--> statement-breakpoint
-- Private to whoever made it (the template holds stop contacts).
create policy errand_schedules_read on public.errand_schedules for select to authenticated using (customer_id = auth.uid());
--> statement-breakpoint

-- ── Shape ───────────────────────────────────────────────────────────────────────
alter table public.errand_schedules add constraint errand_schedules_kind check (
  (kind = 'once' and weekdays is null and local_time is null and until_date is null)
  or (kind = 'weekly' and cardinality(weekdays) between 1 and 7 and weekdays <@ array[1, 2, 3, 4, 5, 6, 7]::smallint[]
      and local_time ~ '^([01][0-9]|2[0-3]):[0-5][0-9]$')
);
--> statement-breakpoint
alter table public.errand_schedules add constraint errand_schedules_until check (until_date is null or until_date ~ '^\d{4}-\d{2}-\d{2}$');
--> statement-breakpoint
-- Active and paused schedules know when they're next due; ended ones don't.
alter table public.errand_schedules add constraint errand_schedules_next check ((status = 'ended') = (next_run_at is null));
--> statement-breakpoint
alter table public.errand_schedules add constraint errand_schedules_title check (char_length(title) between 1 and 200);
--> statement-breakpoint

create or replace function app.enforce_schedule_rules() returns trigger language plpgsql security definer set search_path = public as $$
declare n int;
begin
  if tg_op = 'UPDATE' then
    if new.market_id <> old.market_id or new.customer_id <> old.customer_id or new.kind <> old.kind
       or new.business_account_id is distinct from old.business_account_id then
      raise exception 'a schedule''s owner, market, team and kind cannot change' using errcode = 'check_violation';
    end if;
    if old.status = 'ended' and new.status <> 'ended' then
      raise exception 'an ended schedule cannot restart' using errcode = 'check_violation';
    end if;
    new.updated_at := now();
    return new;
  end if;
  if not exists (select 1 from users u where u.id = new.customer_id and u.market_id = new.market_id and u.status = 'active') then
    raise exception 'a schedule belongs to an active account in its market' using errcode = 'check_violation';
  end if;
  if new.business_account_id is not null and not exists (
    select 1 from business_members m join business_accounts b on b.id = m.business_id
    where m.business_id = new.business_account_id and m.user_id = new.customer_id and m.role in ('admin', 'poster')
      and b.status = 'active' and b.market_id = new.market_id
  ) then
    raise exception 'only the team''s admins and posters can schedule errands for it' using errcode = 'check_violation';
  end if;
  select count(*) into n from errand_schedules where customer_id = new.customer_id and status <> 'ended';
  if n >= 20 then
    raise exception 'too many schedules' using errcode = 'check_violation';
  end if;
  return new;
end $$;
--> statement-breakpoint
create trigger errand_schedules_rules before insert or update on public.errand_schedules for each row execute function app.enforce_schedule_rules();
--> statement-breakpoint
create trigger errand_schedules_no_delete before delete on public.errand_schedules for each row execute function app.forbid_change();
--> statement-breakpoint

-- ── Errands posted by a schedule ────────────────────────────────────────────────
-- Fixed at creation, and only the schedule's own customer can post from it.
create or replace function app.enforce_errand_schedule() returns trigger language plpgsql security definer set search_path = public as $$
begin
  if tg_op = 'UPDATE' and new.schedule_id is distinct from old.schedule_id then
    raise exception 'the schedule an errand came from cannot change' using errcode = 'check_violation';
  end if;
  if tg_op = 'INSERT' and new.schedule_id is not null
     and not exists (select 1 from errand_schedules s where s.id = new.schedule_id and s.customer_id = new.customer_id
                     and s.business_account_id is not distinct from new.business_account_id) then
    raise exception 'an errand can only come from its customer''s own schedule' using errcode = 'check_violation';
  end if;
  return new;
end $$;
--> statement-breakpoint
create trigger errands_schedule before insert or update of schedule_id on public.errands for each row execute function app.enforce_errand_schedule();
