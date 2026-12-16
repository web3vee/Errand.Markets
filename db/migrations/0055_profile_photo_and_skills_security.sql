-- Profiles (docs/architecture/30): a profile photo on every account, and the kinds of errand a Runner
-- likes to do. Privileges, RLS and integrity.

-- ── Profile photo ──────────────────────────────────────────────────────────────────────────────
-- Set and cleared by the server (identity/profile.ts), never by clients directly: no column grant.
alter table public.users add constraint users_avatar_media_id_fk foreign key (avatar_media_id) references public.media(id);
--> statement-breakpoint
-- A profile photo is the user's own upload of kind 'avatar', still stored and not due for removal.
create or replace function app.enforce_user_avatar() returns trigger language plpgsql security definer set search_path = public as $$
begin
  if new.avatar_media_id is not null and new.avatar_media_id is distinct from old.avatar_media_id and not exists (
    select 1 from media m where m.id = new.avatar_media_id and m.owner_id = new.id and m.kind = 'avatar'
      and m.removed_at is null and m.remove_after is null
  ) then
    raise exception 'a profile photo must be the user''s own photo upload' using errcode = 'check_violation';
  end if;
  return new;
end $$;
--> statement-breakpoint
create trigger users_avatar before update of avatar_media_id on public.users for each row execute function app.enforce_user_avatar();
--> statement-breakpoint
-- An avatar upload is never attached to an errand, chat or support thread.
alter table public.media add constraint media_avatar_unattached check (
  kind::text <> 'avatar' or num_nonnulls(errand_id, conversation_id, support_thread_id) = 0
);
--> statement-breakpoint

-- ── Runner skills ──────────────────────────────────────────────────────────────────────────────
grant select, insert, delete on public.runner_skills to authenticated;
--> statement-breakpoint
alter table public.runner_skills enable row level security;
--> statement-breakpoint
create policy runner_skills_read on public.runner_skills for select to authenticated
  using (user_id = auth.uid() or exists (select 1 from public.runner_profiles p where p.user_id = runner_skills.user_id and app.is_admin_for(p.market_id, 'ops')));
--> statement-breakpoint
create policy runner_skills_insert_own on public.runner_skills for insert to authenticated with check (user_id = auth.uid());
--> statement-breakpoint
create policy runner_skills_delete_own on public.runner_skills for delete to authenticated using (user_id = auth.uid());
--> statement-breakpoint
-- A skill is one of the Runner's own market's active kinds of errand.
create or replace function app.enforce_runner_skill() returns trigger language plpgsql security definer set search_path = public as $$
begin
  if not exists (
    select 1 from runner_profiles p join errand_categories c on c.market_id = p.market_id
    where p.user_id = new.user_id and c.id = new.category_id and c.active
  ) then
    raise exception 'a skill must be one of the market''s kinds of errand' using errcode = 'check_violation';
  end if;
  return new;
end $$;
--> statement-breakpoint
create trigger runner_skills_rules before insert on public.runner_skills for each row execute function app.enforce_runner_skill();
