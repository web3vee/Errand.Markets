-- Promo codes and referrals (docs/architecture/23): privileges, RLS and integrity.
-- Everything here is read and written by the server only; no client access at all.
revoke all on public.promo_codes, public.promo_redemptions, public.referral_programs, public.referral_codes, public.referrals from anon, authenticated;
--> statement-breakpoint
alter table public.promo_codes enable row level security;
--> statement-breakpoint
alter table public.promo_redemptions enable row level security;
--> statement-breakpoint
alter table public.referral_programs enable row level security;
--> statement-breakpoint
alter table public.referral_codes enable row level security;
--> statement-breakpoint
alter table public.referrals enable row level security;
--> statement-breakpoint

-- ── Codes ────────────────────────────────────────────────────────────────────────
alter table public.promo_codes add constraint promo_codes_code check (code ~ '^[A-Z0-9]{3,20}$');
--> statement-breakpoint
alter table public.promo_codes add constraint promo_codes_kind check (
  (kind = 'fixed' and amount_minor > 0 and percent_bps is null and max_discount_minor is null)
  or (kind = 'percent' and amount_minor is null and percent_bps between 1 and 10000 and (max_discount_minor is null or max_discount_minor > 0))
);
--> statement-breakpoint
alter table public.promo_codes add constraint promo_codes_limits check ((max_uses is null or max_uses > 0) and (starts_at is null or ends_at is null or ends_at > starts_at));
--> statement-breakpoint
alter table public.promo_codes add constraint promo_codes_note check (note is null or length(note) <= 200);
--> statement-breakpoint
-- What a code gives can't change once made (redemptions point at it); only `active`, `ends_at` and `max_uses` can.
create or replace function app.enforce_promo_code() returns trigger language plpgsql security definer set search_path = public as $$
begin
  if tg_op = 'DELETE' then raise exception 'promo codes are kept' using errcode = 'check_violation'; end if;
  if (new.market_id, new.code, new.kind, new.amount_minor, new.percent_bps, new.max_discount_minor, new.first_errand_only, new.starts_at, new.created_at)
     is distinct from (old.market_id, old.code, old.kind, old.amount_minor, old.percent_bps, old.max_discount_minor, old.first_errand_only, old.starts_at, old.created_at) then
    raise exception 'a promo code''s terms are fixed' using errcode = 'check_violation';
  end if;
  return new;
end $$;
--> statement-breakpoint
create trigger promo_codes_rules before update or delete on public.promo_codes for each row execute function app.enforce_promo_code();
--> statement-breakpoint

-- ── Redemptions ─────────────────────────────────────────────────────────────────
alter table public.promo_redemptions add constraint promo_redemptions_amount_positive check (amount_minor > 0);
--> statement-breakpoint
create or replace function app.enforce_promo_redemption() returns trigger language plpgsql security definer set search_path = public as $$
begin
  if tg_op = 'DELETE' then raise exception 'redemptions are kept' using errcode = 'check_violation'; end if;
  if old.released_at is not null or new.released_at is null
     or (new.id, new.promo_id, new.customer_id, new.errand_id, new.payment_intent_id, new.amount_minor, new.created_at)
        is distinct from (old.id, old.promo_id, old.customer_id, old.errand_id, old.payment_intent_id, old.amount_minor, old.created_at) then
    raise exception 'a redemption can only be released, once' using errcode = 'check_violation';
  end if;
  return new;
end $$;
--> statement-breakpoint
create trigger promo_redemptions_rules before update or delete on public.promo_redemptions for each row execute function app.enforce_promo_redemption();
--> statement-breakpoint

-- ── Discounts on a payment ──────────────────────────────────────────────────────
alter table public.payment_intents add constraint payment_intents_discounts check (
  promo_minor >= 0 and credit_minor >= 0
  and (promo_minor > 0) = (promo_code_id is not null)
  and (purpose = 'escrow_funding' or (promo_minor = 0 and credit_minor = 0))
);
--> statement-breakpoint
alter table public.payment_intents add constraint payment_intents_promo_fk foreign key (promo_code_id) references public.promo_codes(id);
--> statement-breakpoint
create or replace function app.enforce_payment_discounts() returns trigger language plpgsql security definer set search_path = public as $$
begin
  if (new.promo_code_id, new.promo_minor, new.credit_minor) is distinct from (old.promo_code_id, old.promo_minor, old.credit_minor) then
    raise exception 'a payment''s discounts are fixed' using errcode = 'check_violation';
  end if;
  return new;
end $$;
--> statement-breakpoint
create trigger payment_intents_discounts_fixed before update on public.payment_intents for each row execute function app.enforce_payment_discounts();
--> statement-breakpoint

-- ── Referrals ───────────────────────────────────────────────────────────────────
alter table public.referral_programs add constraint referral_programs_amounts check (
  (reward_minor is null or reward_minor > 0) and (runner_bonus_minor is null or runner_bonus_minor > 0)
  and runner_errands between 1 and 50 and max_per_referrer between 1 and 1000
);
--> statement-breakpoint
alter table public.referral_codes add constraint referral_codes_code check (code ~ '^[A-Z0-9]{6,12}$');
--> statement-breakpoint
create trigger referral_codes_frozen before update or delete on public.referral_codes for each row execute function app.forbid_change();
--> statement-breakpoint
alter table public.referrals add constraint referrals_not_self check (referrer_id <> referred_id);
--> statement-breakpoint
alter table public.referrals add constraint referrals_rewards check (
  (customer_rewarded_at is null) = (customer_errand_id is null) and (runner_rewarded_at is null) = (runner_errand_id is null)
);
--> statement-breakpoint
create or replace function app.enforce_referral() returns trigger language plpgsql security definer set search_path = public as $$
begin
  if tg_op = 'DELETE' then raise exception 'referrals are kept' using errcode = 'check_violation'; end if;
  if (new.id, new.market_id, new.referrer_id, new.referred_id, new.created_at) is distinct from (old.id, old.market_id, old.referrer_id, old.referred_id, old.created_at)
     or (old.customer_rewarded_at is not null and (new.customer_rewarded_at, new.customer_errand_id) is distinct from (old.customer_rewarded_at, old.customer_errand_id))
     or (old.runner_rewarded_at is not null and (new.runner_rewarded_at, new.runner_errand_id) is distinct from (old.runner_rewarded_at, old.runner_errand_id)) then
    raise exception 'a referral only gains its rewards, once each' using errcode = 'check_violation';
  end if;
  return new;
end $$;
--> statement-breakpoint
create trigger referrals_rules before update or delete on public.referrals for each row execute function app.enforce_referral();
--> statement-breakpoint

-- ── Ledger: discounts are a marketing expense; credit is owed to the customer ─────
alter table public.ledger_accounts drop constraint ledger_accounts_purpose;
--> statement-breakpoint
alter table public.ledger_accounts add constraint ledger_accounts_purpose check (purpose in (
  'provider_clearing', 'bank_operating', 'customer_escrow', 'runner_payable', 'payouts_in_transit', 'refunds_payable',
  'tax_payable', 'commission_revenue', 'service_fee_revenue', 'provider_fees', 'chargeback_losses', 'marketing_expense', 'customer_credit'
));
