-- Tips (docs/architecture/20): privileges, RLS and integrity. Clients only read; the server creates a tip
-- when the customer starts paying it and marks it paid on verified provider truth.

-- ── Privileges ───────────────────────────────────────────────────────────────────
revoke all on public.errand_tips from anon, authenticated;
--> statement-breakpoint
grant select on public.errand_tips to authenticated;
--> statement-breakpoint
alter table public.errand_tips enable row level security;
--> statement-breakpoint
-- The customer who tipped, the Runner tipped, and staff (the same people who see the errand's payments).
create policy errand_tips_read on public.errand_tips for select to authenticated using (app.can_see_errand(errand_id));
--> statement-breakpoint

-- ── Shape ───────────────────────────────────────────────────────────────────────
alter table public.errand_tips add constraint errand_tips_amount_positive check (amount_minor > 0);
--> statement-breakpoint
alter table public.errand_tips add constraint errand_tips_paid_at check ((status = 'paid') = (paid_at is not null));
--> statement-breakpoint
alter table public.errand_tips add constraint errand_tips_not_self check (customer_id <> runner_id);
--> statement-breakpoint
alter table public.market_fee_schedules add constraint market_fee_schedules_tip_max check (tip_max_minor is null or tip_max_minor > 0);
--> statement-breakpoint

create or replace function app.enforce_tip_rules() returns trigger language plpgsql security definer set search_path = public as $$
declare e record; cap bigint;
begin
  if tg_op = 'UPDATE' then
    if (new.market_id, new.errand_id, new.customer_id, new.runner_id, new.amount_minor, new.currency)
       is distinct from (old.market_id, old.errand_id, old.customer_id, old.runner_id, old.amount_minor, old.currency) then
      raise exception 'a tip''s errand, people and amount are fixed' using errcode = 'check_violation';
    end if;
    if old.status <> 'pending' and new.status is distinct from old.status then
      raise exception 'a paid or cancelled tip is final' using errcode = 'check_violation';
    end if;
    if old.status <> 'pending' and new.payment_intent_id is distinct from old.payment_intent_id then
      raise exception 'a paid or cancelled tip is final' using errcode = 'check_violation';
    end if;
    return new;
  end if;
  if new.status <> 'pending' then
    raise exception 'a tip starts unpaid' using errcode = 'check_violation';
  end if;
  select * into e from errands where id = new.errand_id;
  if e.customer_id <> new.customer_id or e.runner_id is distinct from new.runner_id or e.market_id <> new.market_id or e.currency <> new.currency then
    raise exception 'only the errand''s customer can tip its Runner' using errcode = 'check_violation';
  end if;
  if e.status not in ('confirmed', 'paid_out') or e.confirmed_at is null or e.confirmed_at < now() - interval '14 days' then
    raise exception 'tips are for errands confirmed in the last 14 days' using errcode = 'check_violation';
  end if;
  select coalesce(f.tip_max_minor, e.price_minor) into cap from market_fee_schedules f where f.id = e.fee_schedule_id;
  if new.amount_minor > coalesce(cap, e.price_minor) then
    raise exception 'tip over the limit' using errcode = 'check_violation';
  end if;
  return new;
end $$;
--> statement-breakpoint
create trigger errand_tips_rules before insert or update on public.errand_tips for each row execute function app.enforce_tip_rules();
--> statement-breakpoint
create trigger errand_tips_no_delete before delete on public.errand_tips for each row execute function app.forbid_change();
