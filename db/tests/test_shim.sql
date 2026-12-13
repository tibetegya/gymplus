-- TESTS ONLY (npm test, npm run db:verify, npm run dev). NEVER applied to a Neon
-- branch that serves users (OPERATIONS §3).
--
-- Applied before db/migrations/*.sql so the suites run on plain PostgreSQL 16
-- (CI service container, local docker or a scratch database on a Neon dev branch):
--   * a stand-in for the managed Neon Auth table neon_auth."user" (only the
--     columns Gymplus reads). On a real branch Neon Auth owns and fills it.
--   * deliberately PERMISSIVE default privileges on schema public (ALL on new
--     tables, sequences and functions to anon/authenticated/service_role), the
--     worst case, so the tests prove every migration's explicit REVOKEs rather
--     than the absence of grants. Real Neon branches have no such defaults.
-- The request roles themselves come from 20261210000000_platform_baseline.sql;
-- they are created here too (idempotently) only because default privileges
-- must name existing roles.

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

alter default privileges in schema public grant all on tables to anon, authenticated, service_role;
alter default privileges in schema public grant all on sequences to anon, authenticated, service_role;
alter default privileges in schema public grant all on functions to anon, authenticated, service_role;

create schema if not exists neon_auth;
create table if not exists neon_auth."user" (
  id              uuid primary key default gen_random_uuid(),
  email           text unique,
  "emailVerified" boolean not null default false,
  banned          boolean default false
);
create table if not exists neon_auth.account (
  id           uuid primary key default gen_random_uuid(),
  "userId"     uuid not null references neon_auth."user" (id) on delete cascade,
  "providerId" text not null,
  "accountId"  text not null
);
