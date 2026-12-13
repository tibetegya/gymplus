-- Platform baseline (ADR 0006): the database roles and request-identity helpers
-- every later migration relies on. On Supabase the platform provided these; on
-- Neon (Lakebase Postgres 16) Gymplus owns them, so they are a real migration,
-- applied first, on every branch.
--
--   * anon / authenticated: NOLOGIN, no BYPASSRLS. The server switches to one of
--     them per request (src/server/db-context.ts) so Postgres RLS is the
--     enforcement point, exactly as before.
--   * service_role: NOLOGIN, BYPASSRLS. Server-side and operator paths only.
--   * auth.jwt() / auth.uid() / auth.role(): read the transaction-local
--     `request.jwt.claims` GUC that withCaller() sets. Nothing else sets it: the
--     Neon Data API (PostgREST) is NOT enabled for this project.
--   * auth.users: Gymplus-owned identity registry (ids only in production). Rows
--     are registered from Neon Auth by private.register_identity()
--     (20261216000000_neon_identity.sql); app tables keep their foreign keys here.
--
-- Prerequisite: Managed Neon Auth must be enabled on the branch FIRST. This
-- check runs before anything else in the first migration, so a branch without
-- Neon Auth gets no Gymplus object at all (never a half-applied schema); the
-- last migration (20261216000000_neon_identity.sql) reads neon_auth."user".
-- Tests provide a stand-in in db/tests/test_shim.sql.
--
-- Idempotent: a branch created from an already-migrated parent keeps its roles.
-- No default privileges are granted: every table/function grant is explicit in
-- the migration that creates it.

do $$
begin
  if to_regclass('neon_auth."user"') is null or to_regclass('neon_auth.account') is null then
    raise exception 'neon_auth."user" not found: enable Neon Auth on this branch before applying migrations (OPERATIONS §3)';
  end if;
end
$$;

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

-- The migrating role is the role the app and operator connections log in as
-- (OPERATIONS §3); it must be able to SET ROLE to each request role. PG16 does
-- not grant SET to a role's creator by default (createrole_self_grant is empty).
do $$
begin
  execute format('grant anon, authenticated, service_role to %I with set true', current_user);
end
$$;

create schema if not exists auth;
revoke all on schema auth from public;
grant usage on schema auth to anon, authenticated, service_role;
grant usage on schema public to anon, authenticated, service_role;

create table if not exists auth.users (
  id         uuid primary key,
  -- Fixtures only. Production registration (private.register_identity) stores
  -- the id alone; the email stays in Neon Auth (neon_auth."user").
  email      text unique,
  created_at timestamptz not null default now()
);
revoke all on auth.users from public, anon, authenticated, service_role;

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

revoke all on function auth.jwt(), auth.uid(), auth.role() from public;
grant execute on function auth.jwt(), auth.uid(), auth.role() to anon, authenticated, service_role;
