-- Saved places (docs/architecture/31): privileges, RLS and integrity. All writes go through server use
-- cases; clients only read their own places. Runners and staff never read this table: an errand carries
-- its own copy of a stop in `places`, under the existing "exact pin only after payment" rule.
revoke all on public.saved_places from anon, authenticated;
--> statement-breakpoint
grant select on public.saved_places to authenticated;
--> statement-breakpoint
alter table public.saved_places enable row level security;
--> statement-breakpoint
create policy saved_places_read on public.saved_places for select to authenticated using (user_id = auth.uid());
--> statement-breakpoint
alter table public.saved_places add constraint saved_places_label_length check (length(btrim(label)) between 1 and 40 and label = btrim(label));
--> statement-breakpoint
alter table public.saved_places add constraint saved_places_landmark_length check (length(btrim(landmark)) between 3 and 200);
--> statement-breakpoint
alter table public.saved_places add constraint saved_places_contact_name_length check (contact_name is null or length(contact_name) <= 60);
--> statement-breakpoint
alter table public.saved_places add constraint saved_places_contact_phone check (contact_phone_e164 is null or contact_phone_e164 ~ '^\+[1-9][0-9]{6,14}$');
--> statement-breakpoint
-- No pin means the area's centre; a pin always has both coordinates and says where it came from.
alter table public.saved_places add constraint saved_places_pin_shape check (
  (lat is null and lng is null and pin_source = 'area_center') or (lat is not null and lng is not null and pin_source <> 'area_center')
);
--> statement-breakpoint
alter table public.saved_places add constraint saved_places_pin_range check (lat is null or (lat between -90 and 90 and lng between -180 and 180));
--> statement-breakpoint
create index saved_places_user on public.saved_places (user_id, market_id);
--> statement-breakpoint
create or replace function app.enforce_saved_place_rules() returns trigger language plpgsql security definer set search_path = public as $$
declare um uuid; n int;
begin
  if tg_op = 'UPDATE' and (new.user_id <> old.user_id or new.market_id <> old.market_id or new.created_at <> old.created_at) then
    raise exception 'a saved place cannot move to another person or market' using errcode = 'check_violation';
  end if;
  select market_id into um from users where id = new.user_id;
  if um is distinct from new.market_id then
    raise exception 'a saved place must be in its owner''s market' using errcode = 'check_violation';
  end if;
  if not exists (select 1 from service_areas a where a.id = new.service_area_id and a.market_id = new.market_id) then
    raise exception 'a saved place''s area must be in its market' using errcode = 'check_violation';
  end if;
  if tg_op = 'INSERT' then
    -- Serialise inserts per person so two at once can't both pass the limit.
    perform pg_advisory_xact_lock(hashtextextended('saved_places:' || new.user_id::text, 0));
    select count(*) into n from saved_places where user_id = new.user_id;
    if n >= 10 then
      raise exception 'too many saved places' using errcode = 'check_violation';
    end if;
  end if;
  return new;
end $$;
--> statement-breakpoint
create trigger saved_places_rules before insert or update on public.saved_places for each row execute function app.enforce_saved_place_rules();
