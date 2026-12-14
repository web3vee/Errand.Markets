-- Safety (docs/architecture/15): privileges, RLS and integrity for live locations, safety alerts and
-- handover codes. All writes go through server use cases; clients only read, and only what they need.

-- ── Privileges + RLS ─────────────────────────────────────────────────────────────
revoke all on public.errand_locations, public.safety_alerts, public.handover_codes from anon, authenticated;
--> statement-breakpoint
grant select on public.errand_locations, public.safety_alerts, public.handover_codes to authenticated;
--> statement-breakpoint
alter table public.errand_locations enable row level security;
--> statement-breakpoint
alter table public.safety_alerts enable row level security;
--> statement-breakpoint
alter table public.handover_codes enable row level security;
--> statement-breakpoint

-- Locations: the Runner who shared them; the errand's customer only while the errand is in progress
-- (never after it's done); ops and support admins of the market (to help in an emergency).
create or replace function app.can_track_errand(e uuid) returns boolean
language sql stable security definer set search_path = public as $$
  select exists (select 1 from errands x where x.id = e and x.customer_id = auth.uid() and x.status = 'in_progress')
$$;
--> statement-breakpoint
grant execute on function app.can_track_errand(uuid) to authenticated;
--> statement-breakpoint
create policy errand_locations_read on public.errand_locations for select to authenticated using (
  runner_id = auth.uid()
  or app.can_track_errand(errand_id)
  or app.is_admin_for(market_id, 'ops') or app.is_admin_for(market_id, 'support')
);
--> statement-breakpoint

-- Alerts: whoever raised one sees it; the other party never does (telling them could put someone at
-- more risk); ops and support admins of the market see all.
create policy safety_alerts_read on public.safety_alerts for select to authenticated using (
  raised_by = auth.uid()
  or app.is_admin_for(market_id, 'ops') or app.is_admin_for(market_id, 'support')
);
--> statement-breakpoint

-- Handover code: the customer and admins. The Runner can never read it: entering it is the proof.
create policy handover_codes_read on public.handover_codes for select to authenticated using (
  exists (select 1 from errands x where x.id = errand_id and x.customer_id = auth.uid())
  or app.is_admin_for(market_id, 'ops') or app.is_admin_for(market_id, 'support')
);
--> statement-breakpoint

-- ── Integrity ────────────────────────────────────────────────────────────────────
alter table public.markets add constraint markets_emergency_numbers_shape check (
  emergency_numbers <@ array[]::text[] or array_to_string(emergency_numbers, ',') ~ '^[0-9]{2,6}(,[0-9]{2,6})*$'
);
--> statement-breakpoint
alter table public.errand_locations add constraint errand_locations_range check (
  lat between -90 and 90 and lng between -180 and 180 and (accuracy_m is null or accuracy_m between 0 and 100000)
);
--> statement-breakpoint
alter table public.handover_codes add constraint handover_codes_shape check (code ~ '^[0-9]{4}$' and attempts >= 0);
--> statement-breakpoint
alter table public.safety_alerts add constraint safety_alerts_raiser check (
  (kind = 'sos' and raised_by is not null and raised_role is not null)
  or (kind <> 'sos' and raised_by is null and raised_role is null)
);
--> statement-breakpoint
alter table public.safety_alerts add constraint safety_alerts_position check (
  (lat is null) = (lng is null) and (lat is null or (lat between -90 and 90 and lng between -180 and 180))
);
--> statement-breakpoint
alter table public.safety_alerts add constraint safety_alerts_lifecycle check (
  (status = 'open' and acknowledged_at is null and resolved_at is null)
  or (status = 'acknowledged' and acknowledged_at is not null and acknowledged_by is not null and resolved_at is null)
  or (status = 'resolved' and resolved_at is not null and resolved_by is not null)
);
--> statement-breakpoint
alter table public.safety_alerts add constraint safety_alerts_text_length check (
  (note is null or char_length(note) <= 500) and (resolution_note is null or char_length(resolution_note) <= 1000)
);
--> statement-breakpoint

-- Points only from the errand's assigned Runner, in the errand's market, while it's in progress.
create or replace function app.enforce_location_rules() returns trigger language plpgsql security definer set search_path = public as $$
declare e record;
begin
  select market_id, runner_id, status into e from errands where id = new.errand_id;
  if e.status is distinct from 'in_progress' then
    raise exception 'locations are only shared while an errand is in progress' using errcode = 'check_violation';
  end if;
  if new.runner_id is distinct from e.runner_id or new.market_id is distinct from e.market_id then
    raise exception 'only the assigned Runner shares a location, in the errand''s market' using errcode = 'check_violation';
  end if;
  return new;
end $$;
--> statement-breakpoint
create trigger errand_locations_rules before insert on public.errand_locations for each row execute function app.enforce_location_rules();
--> statement-breakpoint
-- Points are evidence: never edited. (The retention sweep deletes old ones as the service role.)
create or replace function app.forbid_update() returns trigger language plpgsql as $$
begin raise exception '% rows cannot be changed', tg_table_name using errcode = 'insufficient_privilege'; end $$;
--> statement-breakpoint
create trigger errand_locations_no_update before update on public.errand_locations for each row execute function app.forbid_update();
--> statement-breakpoint

create or replace function app.enforce_safety_alert_rules() returns trigger language plpgsql security definer set search_path = public as $$
declare e record;
begin
  if tg_op = 'DELETE' then
    raise exception 'safety alerts are kept for the record' using errcode = 'insufficient_privilege';
  end if;
  if tg_op = 'UPDATE' then
    if (new.errand_id, new.market_id, new.kind, new.raised_by, new.raised_role, new.lat, new.lng, new.note, new.created_at)
       is distinct from (old.errand_id, old.market_id, old.kind, old.raised_by, old.raised_role, old.lat, old.lng, old.note, old.created_at) then
      raise exception 'only the handling of a safety alert can change' using errcode = 'check_violation';
    end if;
    if old.status = 'resolved' then
      raise exception 'a resolved safety alert is final' using errcode = 'check_violation';
    end if;
    return new;
  end if;
  select market_id, customer_id, runner_id into e from errands where id = new.errand_id;
  if new.market_id is distinct from e.market_id then
    raise exception 'safety alert must be in the errand''s market' using errcode = 'check_violation';
  end if;
  if new.kind = 'sos' and not ((new.raised_role = 'customer' and new.raised_by = e.customer_id)
       or (new.raised_role = 'runner' and new.raised_by = e.runner_id)) then
    raise exception 'only the customer or the assigned Runner can ask for help on an errand' using errcode = 'check_violation';
  end if;
  return new;
end $$;
--> statement-breakpoint
create trigger safety_alerts_rules before insert or update or delete on public.safety_alerts for each row execute function app.enforce_safety_alert_rules();
--> statement-breakpoint

create or replace function app.enforce_handover_rules() returns trigger language plpgsql security definer set search_path = public as $$
begin
  if tg_op = 'DELETE' then
    raise exception 'handover codes are kept for the record' using errcode = 'insufficient_privilege';
  end if;
  if tg_op = 'UPDATE' then
    if (new.errand_id, new.market_id, new.code, new.created_at) is distinct from (old.errand_id, old.market_id, old.code, old.created_at) then
      raise exception 'a handover code cannot change' using errcode = 'check_violation';
    end if;
    if old.verified_at is not null and new.verified_at is distinct from old.verified_at then
      raise exception 'a verified handover is final' using errcode = 'check_violation';
    end if;
    return new;
  end if;
  if new.market_id is distinct from (select market_id from errands where id = new.errand_id) then
    raise exception 'handover code must be in the errand''s market' using errcode = 'check_violation';
  end if;
  return new;
end $$;
--> statement-breakpoint
create trigger handover_codes_rules before insert or update or delete on public.handover_codes for each row execute function app.enforce_handover_rules();
