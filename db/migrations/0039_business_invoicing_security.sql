-- Invoice billing for business accounts (docs/architecture/22): privileges, RLS and integrity.

-- ── Billing settings ─────────────────────────────────────────────────────────────
alter table public.business_accounts add constraint business_accounts_billing check (
  billing = 'card'
  or (billing = 'invoice' and credit_limit_minor > 0 and terms_days between 1 and 90)
);
--> statement-breakpoint

-- ── Charging an errand to the business ───────────────────────────────────────────
-- A payment "from" invoice:<business> is only for a team errand of that business, while it's invoice
-- billed and open, by someone who may post for it.
create or replace function app.enforce_invoice_intent() returns trigger language plpgsql security definer set search_path = public as $$
declare e record;
begin
  select * into e from errands where id = new.errand_id;
  if e.business_account_id is null or 'invoice:' || e.business_account_id::text <> new.provider then
    raise exception 'only a team errand can be charged to its own business' using errcode = 'check_violation';
  end if;
  if not exists (
    select 1 from business_accounts b join business_members m on m.business_id = b.id
    where b.id = e.business_account_id and b.status = 'active' and b.billing = 'invoice'
      and m.user_id = new.customer_id and m.role in ('admin', 'poster')
  ) then
    raise exception 'this business isn''t invoice billed, or you can''t charge it' using errcode = 'check_violation';
  end if;
  return new;
end $$;
--> statement-breakpoint
create trigger payment_intents_invoice before insert on public.payment_intents for each row
  when (new.provider like 'invoice:%') execute function app.enforce_invoice_intent();
--> statement-breakpoint

-- ── Privileges + RLS ─────────────────────────────────────────────────────────────
revoke all on public.business_invoices, public.business_invoice_items from anon, authenticated;
--> statement-breakpoint
grant select on public.business_invoices, public.business_invoice_items to authenticated;
--> statement-breakpoint
alter table public.business_invoices enable row level security;
--> statement-breakpoint
alter table public.business_invoice_items enable row level security;
--> statement-breakpoint
-- The business's admins and the market's finance staff.
create policy business_invoices_read on public.business_invoices for select to authenticated using (
  app.is_business_admin(business_id) or app.is_admin_for(market_id, 'finance')
);
--> statement-breakpoint
create policy business_invoice_items_read on public.business_invoice_items for select to authenticated using (
  exists (select 1 from business_invoices i where i.id = invoice_id and (app.is_business_admin(i.business_id) or app.is_admin_for(i.market_id, 'finance')))
);
--> statement-breakpoint

-- ── Invoices ────────────────────────────────────────────────────────────────────
alter table public.business_invoices add constraint business_invoices_shape check (
  amount_minor > 0 and period ~ '^\d{4}-(0[1-9]|1[0-2])$' and due_at > issued_at
  and (status = 'paid') = (paid_at is not null)
  and (status = 'open' or (char_length(paid_reference) between 3 and 100 and marked_paid_by is not null))
);
--> statement-breakpoint
create or replace function app.enforce_invoice_rules() returns trigger language plpgsql security definer set search_path = public as $$
begin
  if (new.business_id, new.market_id, new.number, new.period, new.amount_minor, new.currency, new.issued_at, new.due_at)
     is distinct from (old.business_id, old.market_id, old.number, old.period, old.amount_minor, old.currency, old.issued_at, old.due_at) then
    raise exception 'an issued invoice cannot change' using errcode = 'check_violation';
  end if;
  if old.status = 'paid' and (new.status, new.paid_at, new.paid_reference, new.marked_paid_by) is distinct from (old.status, old.paid_at, old.paid_reference, old.marked_paid_by) then
    raise exception 'a paid invoice is final' using errcode = 'check_violation';
  end if;
  return new;
end $$;
--> statement-breakpoint
create trigger business_invoices_rules before update on public.business_invoices for each row execute function app.enforce_invoice_rules();
--> statement-breakpoint
create trigger business_invoices_no_delete before delete on public.business_invoices for each row execute function app.forbid_change();
--> statement-breakpoint
-- At commit: an invoice adds up to its items.
create or replace function app.invoice_adds_up() returns trigger language plpgsql security definer set search_path = public as $$
declare total bigint;
begin
  select coalesce(sum(amount_minor), 0) into total from business_invoice_items where invoice_id = new.id;
  if total <> new.amount_minor then
    raise exception 'invoice % does not add up to its items', new.number using errcode = 'check_violation';
  end if;
  return null;
end $$;
--> statement-breakpoint
create constraint trigger business_invoices_adds_up after insert on public.business_invoices deferrable initially deferred
  for each row execute function app.invoice_adds_up();
--> statement-breakpoint

-- ── Items: each is a real movement on that business's account ───────────────────────
create or replace function app.enforce_invoice_item() returns trigger language plpgsql security definer set search_path = public as $$
declare b uuid; net bigint; k text; eid uuid;
begin
  select business_id into b from business_invoices where id = new.invoice_id;
  select t.kind, t.errand_id, coalesce(sum(case when e.side = 'debit' then e.amount_minor else -e.amount_minor end), 0)
    into k, eid, net
  from ledger_transactions t join ledger_entries e on e.transaction_id = t.id join ledger_accounts a on a.id = e.account_id
  where t.id = new.ledger_transaction_id and a.purpose = 'provider_clearing' and a.owner_key = 'invoice:' || b::text
  group by t.kind, t.errand_id;
  if k is null or k not in ('escrow_funded', 'topup_funded', 'refund_settled') or eid is distinct from new.errand_id
     or net <> new.amount_minor or k <> new.kind then
    raise exception 'an invoice item must match a charge or refund on the business''s account' using errcode = 'check_violation';
  end if;
  return new;
end $$;
--> statement-breakpoint
create trigger business_invoice_items_rules before insert on public.business_invoice_items for each row execute function app.enforce_invoice_item();
--> statement-breakpoint
create trigger business_invoice_items_frozen before update or delete on public.business_invoice_items for each row execute function app.forbid_change();
