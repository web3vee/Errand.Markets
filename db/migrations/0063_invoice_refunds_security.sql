-- Refunding invoice payments that weren't owed through the provider's refund API (docs/architecture/22).
-- refund_due → refund_pending (sent) → refunded, or → refund_failed for finance to send again or refund by hand.

update public.business_invoice_payments set refunded_via = 'manual' where status = 'refunded' and refunded_via is null;
--> statement-breakpoint
alter table public.business_invoice_payments drop constraint business_invoice_payments_shape;
--> statement-breakpoint
alter table public.business_invoice_payments add constraint business_invoice_payments_shape check (
  amount_minor > 0
  and status in ('created', 'pending', 'succeeded', 'failed', 'expired', 'refund_due', 'refund_pending', 'refund_failed', 'refunded')
  and (provider not like 'invoice:%')
  and (status <> 'succeeded' or succeeded_at is not null)
  and (status not in ('refund_due', 'refund_pending', 'refund_failed', 'refunded') or (received_minor > 0 and succeeded_at is not null))
  and (status <> 'refund_pending' or refund_sent_at is not null)
  and ((status = 'refunded') = (refunded_via is not null))
  and ((status = 'refunded') = (refunded_at is not null))
  and (refunded_via is null or refunded_via = 'provider'
    or (refunded_via = 'manual' and refunded_by is not null and char_length(refund_reference) between 3 and 100))
  and (refund_reference is null or char_length(refund_reference) between 3 and 100)
);
--> statement-breakpoint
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
    or (old.status = 'refund_due' and new.status in ('refund_pending', 'refunded'))
    or (old.status = 'refund_pending' and new.status in ('refund_due', 'refund_failed', 'refunded'))
    or (old.status = 'refund_failed' and new.status in ('refund_due', 'refunded'))
  ) then
    raise exception 'invoice payment cannot go from % to %', old.status, new.status using errcode = 'check_violation';
  end if;
  -- Money being refunded: what arrived, and from where, is settled.
  if old.status in ('refund_due', 'refund_pending', 'refund_failed')
     and (new.provider_ref, new.received_minor, new.succeeded_at, new.provider_fee_minor)
       is distinct from (old.provider_ref, old.received_minor, old.succeeded_at, old.provider_fee_minor) then
    raise exception 'a payment held for a refund cannot change what was received' using errcode = 'check_violation';
  end if;
  if old.status in ('succeeded', 'refunded') and row(new.*) is distinct from row(old.*) then
    raise exception 'a finished invoice payment is final' using errcode = 'check_violation';
  end if;
  return new;
end $$;
