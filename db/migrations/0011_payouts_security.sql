-- Stage 6 milestone 2: payouts. Clients read only their own payouts; bank details and batches are server-only.
revoke all on public.payout_accounts, public.payouts, public.payout_items, public.payout_batches from anon, authenticated;
--> statement-breakpoint
grant select on public.payouts to authenticated;
--> statement-breakpoint
alter table public.payout_accounts enable row level security;
--> statement-breakpoint
alter table public.payouts enable row level security;
--> statement-breakpoint
alter table public.payout_items enable row level security;
--> statement-breakpoint
alter table public.payout_batches enable row level security;
--> statement-breakpoint
create policy payouts_read on public.payouts for select to authenticated using (runner_id = auth.uid() or app.is_admin_for(market_id, 'finance'));
--> statement-breakpoint

alter table public.payouts add constraint payouts_amount_positive check (amount_minor > 0);
--> statement-breakpoint
alter table public.payout_items add constraint payout_items_amount_positive check (amount_minor > 0);
--> statement-breakpoint
alter table public.payout_accounts add constraint payout_accounts_last4 check (account_number_last4 ~ '^[0-9]{4}$');
--> statement-breakpoint
-- Four-eyes (Q9): a batch needs two DIFFERENT approvers before it can leave draft.
alter table public.payout_batches add constraint payout_batches_four_eyes check (
  (second_approved_by is null or approved_by is distinct from second_approved_by)
  and (status in ('draft', 'cancelled') or (approved_by is not null and second_approved_by is not null))
);
--> statement-breakpoint

create or replace function app.enforce_payout() returns trigger language plpgsql security definer set search_path = public as $$
declare a record; m record;
begin
  select user_id, market_id into a from payout_accounts where id = new.payout_account_id;
  if a.user_id is distinct from new.runner_id or a.market_id is distinct from new.market_id then
    raise exception 'payout must go to the Runner''s own account in the same market' using errcode = 'check_violation';
  end if;
  select currency_code into m from markets where id = new.market_id;
  if new.currency is distinct from m.currency_code then
    raise exception 'payout currency must be the market currency' using errcode = 'check_violation';
  end if;
  if tg_op = 'UPDATE' and old.status in ('paid', 'failed', 'reversed') and new.status is distinct from old.status
     and not (old.status = 'paid' and new.status = 'reversed') then
    raise exception 'payout % is final', old.status using errcode = 'check_violation';
  end if;
  if tg_op = 'UPDATE' and (new.amount_minor, new.runner_id, new.currency) is distinct from (old.amount_minor, old.runner_id, old.currency) then
    raise exception 'payout amount, Runner and currency are fixed' using errcode = 'check_violation';
  end if;
  new.updated_at = now();
  return new;
end $$;
--> statement-breakpoint
create trigger payouts_rules before insert or update on public.payouts for each row execute function app.enforce_payout();
