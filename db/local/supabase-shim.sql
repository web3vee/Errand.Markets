-- LOCAL DEVELOPMENT / TEST ONLY — never run against Supabase.
-- Recreates the small part of Supabase Postgres that our schema and RLS policies rely on:
-- the anon/authenticated/service_role roles and auth.uid()/auth.jwt()/auth.role().
-- Sign-in identities are our own table (public.auth_identities, migration 0024), not auth.users.

do $$ begin create role anon nologin noinherit; exception when duplicate_object then null; end $$;
do $$ begin create role authenticated nologin noinherit; exception when duplicate_object then null; end $$;
do $$ begin create role service_role nologin noinherit bypassrls; exception when duplicate_object then null; end $$;
grant anon, authenticated, service_role to current_user;

create schema if not exists auth;
grant usage on schema auth to anon, authenticated, service_role;

-- Stub so migration 0001 (which referenced Supabase Auth's users table) still applies; 0024 moves the FK off it.
create table if not exists auth.users (id uuid primary key);

-- Same semantics as Supabase: read the verified JWT claims the server sets per transaction.
create or replace function auth.jwt() returns jsonb language sql stable as $$
  select coalesce(nullif(current_setting('request.jwt.claims', true), ''), '{}')::jsonb
$$;
create or replace function auth.uid() returns uuid language sql stable as $$
  select nullif(coalesce(current_setting('request.jwt.claim.sub', true), auth.jwt() ->> 'sub'), '')::uuid
$$;
create or replace function auth.role() returns text language sql stable as $$
  select coalesce(nullif(current_setting('request.jwt.claim.role', true), ''), auth.jwt() ->> 'role')
$$;
grant execute on function auth.jwt(), auth.uid(), auth.role() to anon, authenticated, service_role;
