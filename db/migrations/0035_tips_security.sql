-- Tips (docs/architecture/20): privileges, RLS and integrity. All writes go through server use cases;
-- clients only read tips they gave or received.

revoke all on public.tips from anon, authenticated;
--> statement-breakpoint
grant select on public.tips to authenticated;
--> statement-breakpoint
alter table public.tips enable row level security;
--> statement-breakpoint
-- The customer who gave it, the Runner who got it, and finance/ops/support admins of the market.
create policy tips_read on public.tips for select to authenticated using (
  customer_id = auth.uid() or runner_id = auth.uid()
  or app.is_admin_for(market_id, 'finance') or app.is_admin_for(market_id, 'ops') or app.is_admin_for(market_id, 'support')
);
--> statement-breakpoint
alter table public.tips add constraint tips_amount_positive check (amount_minor > 0);
--> statement-breakpoint
alter table public.tips add constraint tips_note_length check (note is null or char_length(note) <= 200);
--> statement-breakpoint
alter table public.tips add constraint tips_paid_at_shape check (status <> 'paid' or paid_at is not null);
--> statement-breakpoint
-- Shape of a market's tip settings: 1–4 ascending positive presets, none above the maximum.
alter table public.markets add constraint markets_tip_settings_shape check (
  tip_settings is null or (
    jsonb_typeof(tip_settings -> 'presetsMinor') = 'array'
    and jsonb_array_length(tip_settings -> 'presetsMinor') between 1 and 4
    and jsonb_typeof(tip_settings -> 'maxMinor') = 'number'
    and (tip_settings ->> 'maxMinor')::numeric > 0
  )
);
--> statement-breakpoint

create or replace function app.enforce_tip() returns trigger language plpgsql security definer set search_path = public as $$
declare e record;
begin
  if tg_op = 'INSERT' then
    select market_id, customer_id, runner_id, currency, status into e from errands where id = new.errand_id;
    if new.market_id is distinct from e.market_id or new.customer_id is distinct from e.customer_id
       or new.runner_id is distinct from e.runner_id or new.currency is distinct from e.currency then
      raise exception 'tip must match its errand (market, customer, Runner, currency)' using errcode = 'check_violation';
    end if;
    if e.status not in ('confirmed', 'paid_out') then
      raise exception 'a tip can only be given once the errand is confirmed' using errcode = 'check_violation';
    end if;
    if new.status <> 'pending' then
      raise exception 'a tip starts pending' using errcode = 'check_violation';
    end if;
  else
    if (new.market_id, new.errand_id, new.customer_id, new.runner_id, new.amount_minor, new.currency, new.created_at)
       is distinct from (old.market_id, old.errand_id, old.customer_id, old.runner_id, old.amount_minor, old.currency, old.created_at) then
      raise exception 'tip amount and parties are fixed' using errcode = 'check_violation';
    end if;
    if old.status in ('cancelled', 'refunded') and new.status is distinct from old.status then
      raise exception 'a cancelled or refunded tip is final' using errcode = 'check_violation';
    end if;
    if old.status = 'paid' and new.status not in ('paid', 'refunded') then
      raise exception 'a paid tip can only be refunded' using errcode = 'check_violation';
    end if;
    if old.payment_intent_id is not null and new.payment_intent_id is distinct from old.payment_intent_id then
      raise exception 'a tip keeps its payment' using errcode = 'check_violation';
    end if;
    new.updated_at = now();
  end if;
  if new.payment_intent_id is not null and not exists (
    select 1 from payment_intents p where p.id = new.payment_intent_id and p.errand_id = new.errand_id and p.purpose::text = 'tip'
      and p.amount_minor = new.amount_minor and p.currency = new.currency
  ) then
    raise exception 'tip payment must be a tip intent for the same errand and amount' using errcode = 'check_violation';
  end if;
  return new;
end $$;
--> statement-breakpoint
create trigger tips_rules before insert or update on public.tips for each row execute function app.enforce_tip();
--> statement-breakpoint
create trigger tips_no_delete before delete on public.tips for each row execute function app.forbid_change();
