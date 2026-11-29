-- Stage 6 security and ledger invariants (docs/architecture/02 §4, 04).
-- Enforced in Postgres, not just in code:
--   1. entry amounts > 0; the side gives the direction
--   2. every transaction balances (Σ debits = Σ credits, ≥ 2 entries), checked at COMMIT
--   3. entry currency = account currency = transaction currency (no FX), same market
--   4. ledger rows can't be updated or deleted: corrections are reversing transactions
--   5. idempotency keys are unique (unique index in 0008), so a replayed webhook can't double-post

-- ── Privileges + RLS ─────────────────────────────────────────────────────────────
revoke all on public.payment_intents, public.refunds, public.ledger_accounts, public.ledger_transactions, public.ledger_entries from anon, authenticated;
--> statement-breakpoint
grant select on public.payment_intents, public.refunds to authenticated;
--> statement-breakpoint
alter table public.payment_intents enable row level security;
--> statement-breakpoint
alter table public.refunds enable row level security;
--> statement-breakpoint
alter table public.ledger_accounts enable row level security;
--> statement-breakpoint
alter table public.ledger_transactions enable row level security;
--> statement-breakpoint
alter table public.ledger_entries enable row level security;
--> statement-breakpoint
-- The paying customer, and finance/ops/support admins of the market.
create policy payment_intents_read on public.payment_intents for select to authenticated using (
  customer_id = auth.uid() or app.is_admin_for(market_id, 'finance') or app.is_admin_for(market_id, 'ops') or app.is_admin_for(market_id, 'support')
);
--> statement-breakpoint
create policy refunds_read on public.refunds for select to authenticated using (
  exists (select 1 from payment_intents p where p.id = payment_intent_id and p.customer_id = auth.uid())
  or app.is_admin_for(market_id, 'finance') or app.is_admin_for(market_id, 'ops') or app.is_admin_for(market_id, 'support')
);
--> statement-breakpoint
-- Ledger tables: no client access at all (no grants). Server code reads them as the system role.

-- ── Integrity ────────────────────────────────────────────────────────────────────
alter table public.payment_intents add constraint payment_intents_amount_positive check (amount_minor > 0);
--> statement-breakpoint
alter table public.refunds add constraint refunds_amount_positive check (amount_minor > 0);
--> statement-breakpoint
alter table public.ledger_entries add constraint ledger_entries_amount_positive check (amount_minor > 0);
--> statement-breakpoint
alter table public.ledger_accounts add constraint ledger_accounts_purpose check (purpose in (
  'provider_clearing', 'bank_operating', 'customer_escrow', 'runner_payable', 'payouts_in_transit', 'refunds_payable',
  'tax_payable', 'commission_revenue', 'service_fee_revenue', 'provider_fees'
));
--> statement-breakpoint

create or replace function app.enforce_ledger_entry() returns trigger language plpgsql security definer set search_path = public as $$
declare a record; t record;
begin
  select market_id, currency into a from ledger_accounts where id = new.account_id;
  select market_id, currency into t from ledger_transactions where id = new.transaction_id;
  if new.currency is distinct from a.currency or new.currency is distinct from t.currency then
    raise exception 'ledger entry currency must equal its account and transaction currency (no FX)' using errcode = 'check_violation';
  end if;
  if a.market_id is distinct from t.market_id then
    raise exception 'ledger entry account must be in the transaction''s market' using errcode = 'check_violation';
  end if;
  return new;
end $$;
--> statement-breakpoint
create trigger ledger_entries_rules before insert on public.ledger_entries for each row execute function app.enforce_ledger_entry();
--> statement-breakpoint

-- Balanced at COMMIT (deferred), so a transaction's entries can be inserted one by one.
create or replace function app.check_ledger_balanced() returns trigger language plpgsql security definer set search_path = public as $$
declare tx uuid; n int; d bigint; c bigint;
begin
  if tg_table_name = 'ledger_entries' then tx := new.transaction_id; else tx := new.id; end if;
  select count(*), coalesce(sum(amount_minor) filter (where side = 'debit'), 0), coalesce(sum(amount_minor) filter (where side = 'credit'), 0)
    into n, d, c from ledger_entries where transaction_id = tx;
  if n < 2 or d <> c then
    raise exception 'ledger transaction % is unbalanced (% entries, debits %, credits %)', tx, n, d, c using errcode = 'check_violation';
  end if;
  return null;
end $$;
--> statement-breakpoint
create constraint trigger ledger_entries_balanced after insert on public.ledger_entries
  deferrable initially deferred for each row execute function app.check_ledger_balanced();
--> statement-breakpoint
-- Also catches a transaction header with no entries at all.
create constraint trigger ledger_transactions_balanced after insert on public.ledger_transactions
  deferrable initially deferred for each row execute function app.check_ledger_balanced();
--> statement-breakpoint

create trigger ledger_entries_append_only before update or delete on public.ledger_entries for each row execute function app.forbid_change();
--> statement-breakpoint
create trigger ledger_transactions_append_only before update or delete on public.ledger_transactions for each row execute function app.forbid_change();
--> statement-breakpoint
create trigger ledger_accounts_append_only before update or delete on public.ledger_accounts for each row execute function app.forbid_change();
--> statement-breakpoint

create or replace function app.enforce_payment_intent() returns trigger language plpgsql security definer set search_path = public as $$
declare e record;
begin
  select market_id, customer_id, currency into e from errands where id = new.errand_id;
  if new.market_id is distinct from e.market_id or new.customer_id is distinct from e.customer_id or new.currency is distinct from e.currency then
    raise exception 'payment intent must match its errand (market, customer, currency)' using errcode = 'check_violation';
  end if;
  if tg_op = 'UPDATE' and old.status = 'succeeded' and new.status is distinct from 'succeeded' then
    raise exception 'a succeeded payment is final' using errcode = 'check_violation';
  end if;
  if tg_op = 'UPDATE' and (new.amount_minor, new.currency, new.errand_id, new.purpose) is distinct from (old.amount_minor, old.currency, old.errand_id, old.purpose) then
    raise exception 'payment intent amount, currency, errand and purpose are fixed' using errcode = 'check_violation';
  end if;
  new.updated_at = now();
  return new;
end $$;
--> statement-breakpoint
create trigger payment_intents_rules before insert or update on public.payment_intents for each row execute function app.enforce_payment_intent();
--> statement-breakpoint

-- ── Balances (derived; never stored) ─────────────────────────────────────────────
-- Normal balance: assets and expenses are debit-positive, liabilities and revenue credit-positive.
create view public.ledger_balances with (security_invoker = true) as
  select a.id as account_id, a.market_id, a.currency, a.type, a.purpose, a.owner_type, a.owner_id,
    coalesce(sum(e.amount_minor) filter (where e.side = 'debit'), 0)::bigint as debit_total,
    coalesce(sum(e.amount_minor) filter (where e.side = 'credit'), 0)::bigint as credit_total,
    (case when a.type in ('asset', 'expense')
      then coalesce(sum(e.amount_minor) filter (where e.side = 'debit'), 0) - coalesce(sum(e.amount_minor) filter (where e.side = 'credit'), 0)
      else coalesce(sum(e.amount_minor) filter (where e.side = 'credit'), 0) - coalesce(sum(e.amount_minor) filter (where e.side = 'debit'), 0)
    end)::bigint as balance
  from ledger_accounts a left join ledger_entries e on e.account_id = a.id
  group by a.id;
--> statement-breakpoint
revoke all on public.ledger_balances from anon, authenticated;
