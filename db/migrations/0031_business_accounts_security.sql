-- Business accounts (docs/architecture/18): privileges, RLS and integrity. All writes go through server
-- use cases; clients only read. The rules that matter for money (who may post for the team, the
-- per-errand cap and the monthly budget) are enforced here too, so no code path can skip them.

-- ── Errands posted for a business ───────────────────────────────────────────────
alter table public.errands add constraint errands_business_account_id_fk foreign key (business_account_id) references public.business_accounts(id);
--> statement-breakpoint

-- ── Helpers (security definer: no recursive RLS) ────────────────────────────────
create or replace function app.is_business_member(b uuid) returns boolean
language sql stable security definer set search_path = public as $$
  select exists (select 1 from business_members m where m.business_id = b and m.user_id = auth.uid())
$$;
--> statement-breakpoint
create or replace function app.is_business_admin(b uuid) returns boolean
language sql stable security definer set search_path = public as $$
  select exists (select 1 from business_members m where m.business_id = b and m.user_id = auth.uid() and m.role = 'admin')
$$;
--> statement-breakpoint
-- A team errand: any member of the business it was posted for may see it (not its chat, payments or disputes).
create or replace function app.can_see_team_errand(e uuid) returns boolean
language sql stable security definer set search_path = public as $$
  select exists (
    select 1 from errands x join business_members m on m.business_id = x.business_account_id
    where x.id = e and m.user_id = auth.uid()
  )
$$;
--> statement-breakpoint
revoke all on function app.is_business_member(uuid), app.is_business_admin(uuid), app.can_see_team_errand(uuid) from public;
--> statement-breakpoint
grant execute on function app.is_business_member(uuid), app.is_business_admin(uuid), app.can_see_team_errand(uuid) to authenticated;
--> statement-breakpoint

-- ── Privileges ───────────────────────────────────────────────────────────────────
revoke all on public.business_accounts, public.business_members, public.business_invites from anon, authenticated;
--> statement-breakpoint
grant select on public.business_accounts, public.business_members, public.business_invites to authenticated;
--> statement-breakpoint
alter table public.business_accounts enable row level security;
--> statement-breakpoint
alter table public.business_members enable row level security;
--> statement-breakpoint
alter table public.business_invites enable row level security;
--> statement-breakpoint
create policy business_accounts_read on public.business_accounts for select to authenticated using (
  app.is_business_member(id) or app.is_admin_for(market_id, 'ops') or app.is_admin_for(market_id, 'finance') or app.is_admin_for(market_id, 'support')
);
--> statement-breakpoint
-- The team sees the team.
create policy business_members_read on public.business_members for select to authenticated using (app.is_business_member(business_id));
--> statement-breakpoint
-- Invites: the business's admins, and the person invited (by their verified number).
create policy business_invites_read on public.business_invites for select to authenticated using (
  app.is_business_admin(business_id) or phone_e164 = (select u.phone_e164 from users u where u.id = auth.uid())
);
--> statement-breakpoint
-- Extra permissive policies (OR'd with the existing participant/admin ones).
create policy errands_team_read on public.errands for select to authenticated
  using (business_account_id is not null and app.is_business_member(business_account_id));
--> statement-breakpoint
create policy errand_stops_team_read on public.errand_stops for select to authenticated using (app.can_see_team_errand(errand_id));
--> statement-breakpoint
create policy errand_items_team_read on public.errand_items for select to authenticated using (app.can_see_team_errand(errand_id));
--> statement-breakpoint
create policy errand_events_team_read on public.errand_events for select to authenticated using (app.can_see_team_errand(errand_id));
--> statement-breakpoint

-- ── Business accounts ─────────────────────────────────────────────────────────────
alter table public.business_accounts add constraint business_accounts_name_len check (char_length(btrim(name)) between 2 and 80);
--> statement-breakpoint
alter table public.business_accounts add constraint business_accounts_budget_positive check (monthly_budget_minor is null or monthly_budget_minor > 0);
--> statement-breakpoint
alter table public.business_accounts add constraint business_accounts_cap_positive check (errand_cap_minor is null or errand_cap_minor > 0);
--> statement-breakpoint
alter table public.business_accounts add constraint business_accounts_closed_shape check ((status = 'closed') = (closed_at is not null));
--> statement-breakpoint
create or replace function app.enforce_business_account_rules() returns trigger language plpgsql security definer set search_path = public as $$
begin
  if tg_op = 'INSERT' then
    if not exists (select 1 from users u where u.id = new.created_by and u.market_id = new.market_id and u.status = 'active') then
      raise exception 'a business account is created by an active account in its market' using errcode = 'check_violation';
    end if;
    return new;
  end if;
  if new.market_id <> old.market_id or new.created_by <> old.created_by then
    raise exception 'a business account''s market and creator cannot change' using errcode = 'check_violation';
  end if;
  if old.status = 'closed' and new.status <> 'closed' then
    raise exception 'a closed business account cannot be reopened' using errcode = 'check_violation';
  end if;
  return new;
end $$;
--> statement-breakpoint
create trigger business_accounts_rules before insert or update on public.business_accounts for each row execute function app.enforce_business_account_rules();
--> statement-breakpoint
create trigger business_accounts_no_delete before delete on public.business_accounts for each row execute function app.forbid_change();
--> statement-breakpoint

-- ── Members ───────────────────────────────────────────────────────────────────────
create or replace function app.enforce_business_member_rules() returns trigger language plpgsql security definer set search_path = public as $$
declare bm uuid; bs business_status; n int;
begin
  if tg_op = 'UPDATE' and (new.business_id <> old.business_id or new.user_id <> old.user_id) then
    raise exception 'only a member''s role can change' using errcode = 'check_violation';
  end if;
  if tg_op = 'INSERT' then
    select market_id, status into bm, bs from business_accounts where id = new.business_id for update;
    if bs is distinct from 'active' then
      raise exception 'business account is closed' using errcode = 'check_violation';
    end if;
    if not exists (select 1 from users u where u.id = new.user_id and u.market_id = bm and u.status = 'active') then
      raise exception 'a member must be an active account in the business''s market' using errcode = 'check_violation';
    end if;
    select count(*) into n from business_members where business_id = new.business_id;
    if n >= 50 then
      raise exception 'too many members' using errcode = 'check_violation';
    end if;
    select count(*) into n from business_members m join business_accounts b on b.id = m.business_id and b.status = 'active' where m.user_id = new.user_id;
    if n >= 10 then
      raise exception 'too many business accounts' using errcode = 'check_violation';
    end if;
  end if;
  return new;
end $$;
--> statement-breakpoint
create trigger business_members_rules before insert or update on public.business_members for each row execute function app.enforce_business_member_rules();
--> statement-breakpoint
-- An open business with a team always has an admin (checked at commit, so a hand-over can happen in any order).
create or replace function app.business_keeps_an_admin() returns trigger language plpgsql security definer set search_path = public as $$
declare b uuid := coalesce(old.business_id, new.business_id);
begin
  if exists (select 1 from business_accounts where id = b and status = 'active')
     and exists (select 1 from business_members where business_id = b)
     and not exists (select 1 from business_members where business_id = b and role = 'admin') then
    raise exception 'a business account needs at least one admin' using errcode = 'check_violation';
  end if;
  return null;
end $$;
--> statement-breakpoint
create constraint trigger business_members_keep_admin after update or delete on public.business_members
  deferrable initially deferred for each row execute function app.business_keeps_an_admin();
--> statement-breakpoint

-- ── Invites ─────────────────────────────────────────────────────────────────────
alter table public.business_invites add constraint business_invites_phone_shape check (phone_e164 ~ '^\+[1-9][0-9]{6,14}$');
--> statement-breakpoint
alter table public.business_invites add constraint business_invites_expiry check (expires_at > created_at);
--> statement-breakpoint
alter table public.business_invites add constraint business_invites_ended_shape check ((ended_at is null) = (outcome is null));
--> statement-breakpoint
alter table public.business_invites add constraint business_invites_outcome check (outcome is null or outcome in ('accepted', 'declined', 'revoked', 'closed'));
--> statement-breakpoint

-- ── Who may post for a business, the per-errand cap, and the monthly budget ──────
-- An errand's value for these limits: its price plus the estimated cost of items to buy (fees excluded).
-- Counted towards the month it was published in (market time) while it is live or done; drafts,
-- cancelled, expired and refunded errands don't count.
create or replace function app.enforce_errand_business() returns trigger language plpgsql security definer set search_path = public as $$
declare
  b business_accounts%rowtype;
  tz text;
  live constant errand_status[] := array['open', 'offer_accepted', 'funded', 'in_progress', 'completed_pending_confirmation', 'confirmed', 'paid_out', 'disputed']::errand_status[];
  value bigint := new.price_minor + new.item_estimate_minor;
  month_start timestamptz; month_end timestamptz; spent bigint;
  publishing boolean;
begin
  if tg_op = 'UPDATE' and new.business_account_id is distinct from old.business_account_id then
    raise exception 'business_not_allowed: the business an errand is for cannot change' using errcode = 'check_violation';
  end if;
  if new.business_account_id is null then return new; end if;

  publishing := new.status = any(live) and (tg_op = 'INSERT' or not (old.status = any(live)));
  -- Nothing about the money or the poster changed: nothing to check (e.g. a status step after publishing).
  if tg_op = 'UPDATE' and not publishing and new.price_minor = old.price_minor and new.item_estimate_minor = old.item_estimate_minor then
    return new;
  end if;

  select * into b from business_accounts where id = new.business_account_id for update;
  if b.market_id is distinct from new.market_id then
    raise exception 'business_not_allowed: errand and business are in different markets' using errcode = 'check_violation';
  end if;
  if (tg_op = 'INSERT' or publishing) then
    if b.status <> 'active' then
      raise exception 'business_not_allowed: business account is closed' using errcode = 'check_violation';
    end if;
    if not exists (select 1 from business_members m where m.business_id = b.id and m.user_id = new.customer_id and m.role in ('admin', 'poster')) then
      raise exception 'business_not_allowed: only the business''s admins and posters can post for it' using errcode = 'check_violation';
    end if;
  end if;
  if b.errand_cap_minor is not null and value > b.errand_cap_minor then
    raise exception 'business_over_cap: errand is worth more than the business allows per errand' using errcode = 'check_violation';
  end if;
  if b.monthly_budget_minor is not null and new.status = any(live) then
    select timezone into tz from markets where id = b.market_id;
    month_start := date_trunc('month', coalesce(new.published_at, now()) at time zone tz) at time zone tz;
    month_end := (date_trunc('month', coalesce(new.published_at, now()) at time zone tz) + interval '1 month') at time zone tz;
    select coalesce(sum(e.price_minor + e.item_estimate_minor), 0) into spent from errands e
      where e.business_account_id = b.id and e.id <> new.id and e.status = any(live)
        and e.published_at >= month_start and e.published_at < month_end;
    if spent + value > b.monthly_budget_minor then
      raise exception 'business_over_budget: this errand would take the business over its monthly budget' using errcode = 'check_violation';
    end if;
  end if;
  return new;
end $$;
--> statement-breakpoint
create trigger errands_business before insert or update of business_account_id, status, price_minor, item_estimate_minor on public.errands
  for each row execute function app.enforce_errand_business();
