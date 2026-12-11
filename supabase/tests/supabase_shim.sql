-- Minimal stand-in for the pieces of Supabase that W1 migrations rely on, so the
-- RLS suite can run against plain PostgreSQL (CI service container or local docker).
-- Real Supabase already provides all of this; this file is NEVER applied there.
--
-- Mirrors Supabase semantics:
--   * roles anon / authenticated (no BYPASSRLS) and service_role (BYPASSRLS)
--   * auth.uid() / auth.role() / auth.jwt() read the PostgREST `request.jwt.claims` GUC
--   * auth.users holds identities
--   * Supabase's permissive default privileges on schema public (ALL on new
--     tables, sequences and functions to anon/authenticated/service_role), so
--     the tests prove the migration's explicit REVOKEs, not the shim's absence
--     of grants

do $$
begin
  if not exists (select 1 from pg_roles where rolname = 'anon') then
    create role anon nologin noinherit;
  end if;
  if not exists (select 1 from pg_roles where rolname = 'authenticated') then
    create role authenticated nologin noinherit;
  end if;
  if not exists (select 1 from pg_roles where rolname = 'service_role') then
    create role service_role nologin noinherit bypassrls;
  end if;
end
$$;

create schema if not exists auth;
grant usage on schema auth to anon, authenticated, service_role;
grant usage on schema public to anon, authenticated, service_role;

alter default privileges in schema public grant all on tables to anon, authenticated, service_role;
alter default privileges in schema public grant all on sequences to anon, authenticated, service_role;
alter default privileges in schema public grant all on functions to anon, authenticated, service_role;

create table if not exists auth.users (
  id uuid primary key default gen_random_uuid(),
  email text unique,
  phone text unique,
  created_at timestamptz not null default now()
);

create or replace function auth.jwt() returns jsonb
language sql stable
as $$
  select coalesce(nullif(current_setting('request.jwt.claims', true), ''), '{}')::jsonb
$$;

create or replace function auth.uid() returns uuid
language sql stable
as $$
  select nullif(auth.jwt() ->> 'sub', '')::uuid
$$;

create or replace function auth.role() returns text
language sql stable
as $$
  select nullif(auth.jwt() ->> 'role', '')
$$;

grant execute on function auth.jwt(), auth.uid(), auth.role() to anon, authenticated, service_role;

-- Supabase Realtime's publication (postgres_changes reads tables added to it).
do $$
begin
  if not exists (select 1 from pg_publication where pubname = 'supabase_realtime') then
    create publication supabase_realtime;
  end if;
end
$$;
