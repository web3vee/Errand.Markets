-- Business accounts (18): a team admin may confirm a teammate's errand, so they see its photos and proof
-- (only for errands posted for their team). Permissive, OR'd with media_read.
create policy media_team_admin_read on public.media for select to authenticated using (
  errand_id is not null and exists (
    select 1 from public.errands e where e.id = errand_id and e.business_account_id is not null and app.is_business_admin(e.business_account_id)
  )
);
