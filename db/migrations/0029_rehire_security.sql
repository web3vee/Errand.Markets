-- Rehire (docs/architecture/17): privileges, RLS and integrity for saved Runners and errands offered
-- to one of them first. All writes go through server use cases; clients only read their own list.

-- ── Saved Runners ────────────────────────────────────────────────────────────────
revoke all on public.favourite_runners from anon, authenticated;
--> statement-breakpoint
grant select on public.favourite_runners to authenticated;
--> statement-breakpoint
alter table public.favourite_runners enable row level security;
--> statement-breakpoint
-- Private to the customer: the Runner is never told they were saved.
create policy favourite_runners_read on public.favourite_runners for select to authenticated using (customer_id = auth.uid());
--> statement-breakpoint
create or replace function app.enforce_favourite_rules() returns trigger language plpgsql security definer set search_path = public as $$
declare cm uuid; rm uuid; n int;
begin
  if tg_op = 'UPDATE' then
    raise exception 'saved Runners cannot be changed, only removed' using errcode = 'check_violation';
  end if;
  if new.customer_id = new.runner_id then
    raise exception 'cannot save yourself' using errcode = 'check_violation';
  end if;
  select market_id into cm from users where id = new.customer_id;
  select market_id into rm from users where id = new.runner_id;
  if cm is distinct from new.market_id or rm is distinct from new.market_id then
    raise exception 'saved Runner must be in the customer''s market' using errcode = 'check_violation';
  end if;
  if not exists (select 1 from errands e where e.customer_id = new.customer_id and e.runner_id = new.runner_id and e.status in ('confirmed', 'paid_out')) then
    raise exception 'only a Runner who completed an errand for you can be saved' using errcode = 'check_violation';
  end if;
  select count(*) into n from favourite_runners where customer_id = new.customer_id;
  if n >= 50 then
    raise exception 'too many saved Runners' using errcode = 'check_violation';
  end if;
  return new;
end $$;
--> statement-breakpoint
create trigger favourite_runners_rules before insert or update on public.favourite_runners for each row execute function app.enforce_favourite_rules();
--> statement-breakpoint

-- ── Errands offered to a saved Runner first ─────────────────────────────────────
-- No hold times without someone to hold it for (reserved_until is set when the errand is published).
alter table public.errands add constraint errands_reservation_shape check (
  reserved_for is not null or (reserved_until is null and reservation_ended_at is null)
);
--> statement-breakpoint
alter table public.errands add constraint errands_reserved_not_customer check (reserved_for is null or reserved_for <> customer_id);
--> statement-breakpoint
-- Who it is offered to is fixed when the errand is created, and must be one of the customer's saved Runners.
create or replace function app.enforce_errand_reservation() returns trigger language plpgsql security definer set search_path = public as $$
begin
  if tg_op = 'UPDATE' and new.reserved_for is distinct from old.reserved_for then
    raise exception 'who an errand is offered to first cannot change' using errcode = 'check_violation';
  end if;
  if tg_op = 'INSERT' and new.reserved_for is not null
     and not exists (select 1 from favourite_runners f where f.customer_id = new.customer_id and f.runner_id = new.reserved_for) then
    raise exception 'an errand can only be offered first to one of your saved Runners' using errcode = 'check_violation';
  end if;
  return new;
end $$;
--> statement-breakpoint
create trigger errands_reservation before insert or update of reserved_for on public.errands for each row execute function app.enforce_errand_reservation();
