-- Paying an invoice online (docs/architecture/22): privileges, RLS and integrity. Every write goes
-- through the server as the service role; the business's admins and the market's finance staff read.

-- ── Privileges + RLS ─────────────────────────────────────────────────────────────
revoke all on public.business_invoice_payments from anon, authenticated;
--> statement-breakpoint
grant select on public.business_invoice_payments to authenticated;
--> statement-breakpoint
alter table public.business_invoice_payments enable row level security;
--> statement-breakpoint
create policy business_invoice_payments_read on public.business_invoice_payments for select to authenticated using (
  app.is_business_admin(business_id) or app.is_admin_for(market_id, 'finance')
);
--> statement-breakpoint

-- ── Shape ───────────────────────────────────────────────────────────────────────
alter table public.business_invoice_payments add constraint business_invoice_payments_shape check (
  amount_minor > 0
  and status in ('created', 'pending', 'succeeded', 'failed', 'expired', 'refund_due', 'refunded')
  and (provider not like 'invoice:%')
  and (status <> 'succeeded' or succeeded_at is not null)
  and (status not in ('refund_due', 'refunded') or (received_minor > 0 and succeeded_at is not null))
  and ((status = 'refunded') = (refund_reference is not null))
  and (status <> 'refunded' or (char_length(refund_reference) between 3 and 100 and refunded_by is not null and refunded_at is not null))
);
--> statement-breakpoint

-- ── Who may start one, and what may change ──────────────────────────────────────────
create or replace function app.enforce_invoice_payment_rules() returns trigger language plpgsql security definer set search_path = public as $$
declare i record;
begin
  if tg_op = 'INSERT' then
    select * into i from business_invoices where id = new.invoice_id;
    if i.id is null or i.business_id <> new.business_id or i.market_id <> new.market_id
       or i.currency <> new.currency or i.amount_minor <> new.amount_minor then
      raise exception 'an invoice payment must be for the whole invoice, in its business and market' using errcode = 'check_violation';
    end if;
    if i.status <> 'open' then
      raise exception 'this invoice is already paid' using errcode = 'check_violation';
    end if;
    if not exists (select 1 from business_members m join business_accounts b on b.id = m.business_id
                   where m.business_id = new.business_id and m.user_id = new.payer_id and m.role = 'admin') then
      raise exception 'only the business''s admins can pay its invoices' using errcode = 'check_violation';
    end if;
    if new.status <> 'created' then
      raise exception 'an invoice payment starts as created' using errcode = 'check_violation';
    end if;
    return new;
  end if;
  if (new.invoice_id, new.business_id, new.market_id, new.payer_id, new.provider, new.amount_minor, new.currency, new.created_at)
     is distinct from (old.invoice_id, old.business_id, old.market_id, old.payer_id, old.provider, old.amount_minor, old.currency, old.created_at) then
    raise exception 'an invoice payment cannot move to another invoice, payer, provider or amount' using errcode = 'check_violation';
  end if;
  if new.status is distinct from old.status and not (
       (old.status in ('created', 'pending') and new.status in ('pending', 'succeeded', 'failed', 'expired', 'refund_due'))
    or (old.status in ('failed', 'expired') and new.status in ('succeeded', 'refund_due'))
    or (old.status = 'refund_due' and new.status = 'refunded')
  ) then
    raise exception 'invoice payment cannot go from % to %', old.status, new.status using errcode = 'check_violation';
  end if;
  if old.status in ('succeeded', 'refunded') and row(new.*) is distinct from row(old.*) then
    raise exception 'a finished invoice payment is final' using errcode = 'check_violation';
  end if;
  return new;
end $$;
--> statement-breakpoint
create trigger business_invoice_payments_rules before insert or update on public.business_invoice_payments
  for each row execute function app.enforce_invoice_payment_rules();
--> statement-breakpoint
create trigger business_invoice_payments_no_delete before delete on public.business_invoice_payments
  for each row execute function app.forbid_change();
--> statement-breakpoint

-- ── Invoices: paid by transfer (marked by finance) or online (by a payment) ─────────────
update public.business_invoices set paid_via = 'transfer' where status = 'paid' and paid_via is null;
--> statement-breakpoint
alter table public.business_invoices drop constraint business_invoices_shape;
--> statement-breakpoint
alter table public.business_invoices add constraint business_invoices_shape check (
  amount_minor > 0 and period ~ '^\d{4}-(0[1-9]|1[0-2])$' and due_at > issued_at
  and (status = 'paid') = (paid_at is not null)
  and (status = 'paid') = (paid_via is not null)
  and (status = 'open' or char_length(paid_reference) between 3 and 100)
  and (paid_via is null
    or (paid_via = 'transfer' and marked_paid_by is not null and payment_id is null)
    or (paid_via = 'online' and payment_id is not null))
);
--> statement-breakpoint
alter table public.business_invoices add constraint business_invoices_payment_fk foreign key (payment_id) references public.business_invoice_payments(id);
--> statement-breakpoint
create or replace function app.enforce_invoice_rules() returns trigger language plpgsql security definer set search_path = public as $$
begin
  if (new.business_id, new.market_id, new.number, new.period, new.amount_minor, new.currency, new.issued_at, new.due_at)
     is distinct from (old.business_id, old.market_id, old.number, old.period, old.amount_minor, old.currency, old.issued_at, old.due_at) then
    raise exception 'an issued invoice cannot change' using errcode = 'check_violation';
  end if;
  if old.status = 'paid' and (new.status, new.paid_at, new.paid_reference, new.marked_paid_by, new.paid_via, new.payment_id)
     is distinct from (old.status, old.paid_at, old.paid_reference, old.marked_paid_by, old.paid_via, old.payment_id) then
    raise exception 'a paid invoice is final' using errcode = 'check_violation';
  end if;
  -- Paid online: by a succeeded payment of this very invoice, for its amount.
  if new.payment_id is not null and old.payment_id is null and not exists (
    select 1 from business_invoice_payments p where p.id = new.payment_id and p.invoice_id = new.id and p.status = 'succeeded' and p.amount_minor = new.amount_minor
  ) then
    raise exception 'an invoice paid online needs a succeeded payment of it' using errcode = 'check_violation';
  end if;
  return new;
end $$;
