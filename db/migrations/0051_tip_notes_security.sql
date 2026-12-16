-- Tips (docs/architecture/20): a note with the tip, and `refunded` for a paid tip the customer's bank took
-- back (a lost chargeback). Status compared as text: the new enum value can't be used in this transaction.

alter table public.errand_tips add constraint errand_tips_note_length check (note is null or char_length(note) <= 200);
--> statement-breakpoint
alter table public.errand_tips drop constraint errand_tips_paid_at;
--> statement-breakpoint
alter table public.errand_tips add constraint errand_tips_paid_at check ((status::text in ('paid', 'refunded')) = (paid_at is not null));
--> statement-breakpoint

create or replace function app.enforce_tip_rules() returns trigger language plpgsql security definer set search_path = public as $$
declare e record; cap bigint;
begin
  if tg_op = 'UPDATE' then
    if (new.market_id, new.errand_id, new.customer_id, new.runner_id, new.amount_minor, new.currency)
       is distinct from (old.market_id, old.errand_id, old.customer_id, old.runner_id, old.amount_minor, old.currency) then
      raise exception 'a tip''s errand, people and amount are fixed' using errcode = 'check_violation';
    end if;
    -- The note can only be cleared (account deletion), never rewritten.
    if new.note is distinct from old.note and new.note is not null then
      raise exception 'a tip''s note can only be cleared' using errcode = 'check_violation';
    end if;
    -- pending → paid or cancelled; paid → refunded (lost chargeback); nothing else.
    if new.status is distinct from old.status and not (
      old.status::text = 'pending' or (old.status::text = 'paid' and new.status::text = 'refunded')
    ) then
      raise exception 'a paid or cancelled tip is final' using errcode = 'check_violation';
    end if;
    if old.status::text <> 'pending' and new.payment_intent_id is distinct from old.payment_intent_id then
      raise exception 'a paid or cancelled tip is final' using errcode = 'check_violation';
    end if;
    return new;
  end if;
  if new.status::text <> 'pending' then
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
