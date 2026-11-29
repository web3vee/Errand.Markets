-- Stage 6 milestone 3: top-ups, chargebacks, reconciliation, and reopening a paid errand (Q6).

-- ── Privileges + RLS ─────────────────────────────────────────────────────────────
revoke all on public.topup_requests, public.chargebacks, public.reconciliation_issues from anon, authenticated;
--> statement-breakpoint
grant select on public.topup_requests to authenticated;
--> statement-breakpoint
alter table public.topup_requests enable row level security;
--> statement-breakpoint
alter table public.chargebacks enable row level security;
--> statement-breakpoint
alter table public.reconciliation_issues enable row level security;
--> statement-breakpoint
create policy topup_requests_read on public.topup_requests for select to authenticated using (app.can_see_errand(errand_id));
--> statement-breakpoint
alter table public.topup_requests add constraint topup_requests_amount_positive check (amount_minor > 0);
--> statement-breakpoint
alter table public.chargebacks add constraint chargebacks_amount_positive check (amount_minor > 0);
--> statement-breakpoint

-- ── Chargeback losses are an expense account ─────────────────────────────────────
alter table public.ledger_accounts drop constraint ledger_accounts_purpose;
--> statement-breakpoint
alter table public.ledger_accounts add constraint ledger_accounts_purpose check (purpose in (
  'provider_clearing', 'bank_operating', 'customer_escrow', 'runner_payable', 'payouts_in_transit', 'refunds_payable',
  'tax_payable', 'commission_revenue', 'service_fee_revenue', 'provider_fees', 'chargeback_losses'
));
--> statement-breakpoint

-- ── State machine: a paid errand can go back to the market when its Runner backs out (Q6),
--    and an expired errand that still held money becomes `refunded` once it's returned.
create or replace function app.errand_transition_allowed(f public.errand_status, t public.errand_status) returns boolean
language sql immutable as $$
  select (f, t) in (
    ('draft','open'), ('draft','cancelled'),
    ('open','offer_accepted'), ('open','cancelled'), ('open','expired'),
    ('offer_accepted','funded'), ('offer_accepted','open'), ('offer_accepted','cancelled'),
    ('funded','in_progress'), ('funded','cancelled'), ('funded','disputed'), ('funded','open'),
    ('in_progress','completed_pending_confirmation'), ('in_progress','cancelled'), ('in_progress','disputed'), ('in_progress','open'),
    ('completed_pending_confirmation','confirmed'), ('completed_pending_confirmation','disputed'),
    ('disputed','confirmed'), ('disputed','refunded'),
    ('confirmed','paid_out'),
    ('cancelled','refunded'), ('expired','refunded')
  )
$$;
