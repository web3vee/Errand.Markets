-- Price guidance (docs/architecture/29): privileges, RLS and integrity. Starting prices and the on/off
-- switch are written by the server for ops admins (market scope checked there) and read by the server
-- to suggest prices; clients have no access at all.
revoke all on public.price_guide_starts, public.price_guide_settings from anon, authenticated;
--> statement-breakpoint
alter table public.price_guide_starts enable row level security;
--> statement-breakpoint
alter table public.price_guide_settings enable row level security;
--> statement-breakpoint

-- A starting price is for one of the market's own kinds of errand.
create or replace function app.enforce_price_guide_start() returns trigger language plpgsql security definer set search_path = public as $$
begin
  if not exists (select 1 from errand_categories c where c.id = new.category_id and c.market_id = new.market_id) then
    raise exception 'a starting price must be for one of the market''s kinds of errand' using errcode = 'check_violation';
  end if;
  new.updated_at = now();
  return new;
end $$;
--> statement-breakpoint
create trigger price_guide_starts_rules before insert or update on public.price_guide_starts for each row execute function app.enforce_price_guide_start();
--> statement-breakpoint

-- ── Errands: the guide shown at publishing, and the one nudge ───────────────────────
alter table public.errands add constraint errands_guide_shape check (
  (guide_low_minor is null and guide_high_minor is null and guide_source is null)
  or (guide_low_minor > 0 and guide_high_minor >= guide_low_minor and guide_source in ('area', 'distance', 'category', 'starting'))
);
--> statement-breakpoint
alter table public.errands add constraint errands_price_nudge_shape check ((price_nudged_at is null) = (price_nudge_minor is null) and (price_nudge_minor is null or price_nudge_minor > 0));
--> statement-breakpoint
-- The guide is a record of what the customer was shown: set once, when the errand is published.
create or replace function app.enforce_errand_guide() returns trigger language plpgsql security definer set search_path = public as $$
begin
  if tg_op = 'INSERT' then
    if new.guide_source is not null or new.price_nudged_at is not null then
      raise exception 'an errand''s price guide is recorded when it is published' using errcode = 'check_violation';
    end if;
    return new;
  end if;
  if (new.guide_low_minor, new.guide_high_minor, new.guide_source) is distinct from (old.guide_low_minor, old.guide_high_minor, old.guide_source)
     and (old.guide_source is not null or old.status <> 'draft' or new.status <> 'open') then
    raise exception 'an errand''s price guide is fixed once it is published' using errcode = 'check_violation';
  end if;
  if old.price_nudged_at is not null and (new.price_nudged_at, new.price_nudge_minor) is distinct from (old.price_nudged_at, old.price_nudge_minor) then
    raise exception 'an errand is nudged once' using errcode = 'check_violation';
  end if;
  return new;
end $$;
--> statement-breakpoint
create trigger errands_guide before insert or update of guide_low_minor, guide_high_minor, guide_source, price_nudged_at, price_nudge_minor on public.errands
  for each row execute function app.enforce_errand_guide();
--> statement-breakpoint
-- The sweep looks for open errands not yet nudged.
create index errands_price_nudge_due on public.errands (published_at) where status = 'open' and price_nudged_at is null and guide_source is not null;
