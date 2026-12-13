-- Least-privilege runtime login role for `npm start` (ADR 0006 §9 step 3,
-- docs/runbooks/NEON_CUTOVER_PREP.md §5.2). NOT a migration: never applied by
-- `npm test`, `db:verify` or `neon:smoke`. Run once per target branch, as
-- neondb_owner, only inside the owner-approved live window (or on a rehearsal
-- child branch), in one transaction:
--
--   psql "$OWNER_URL" -v ON_ERROR_STOP=1 -1 -f db/ops/gymplus_app_role.sql
--
-- then set the password interactively with `\password gymplus_app` (psql sends
-- only the hash; the password never lands in shell history or this repo).
-- Create the role here, in SQL, not in the Neon Console/API/CLI: roles made
-- there get platform memberships the final check below refuses.
--
-- Fails (and creates nothing) if gymplus_app already exists: re-check the
-- existing role with the final block's query instead of re-granting it.
--
-- "Least privilege" here means no privileges of its own, NOT "cannot bypass
-- RLS": SET on service_role (BYPASSRLS, platform baseline) lets this login
-- bypass RLS by `set role service_role`, by design, because the server's
-- service paths need it (src/server/db-context.ts). Guard the password like
-- neondb_owner's. Needs PostgreSQL >= 16 (WITH INHERIT/SET grant options) and
-- a runner holding ADMIN on the three request roles (neondb_owner gets it by
-- creating them in the baseline migration); the precheck below says which is missing.
do $$
declare
  r text;
begin
  if current_setting('server_version_num')::int < 160000 then
    raise exception 'gymplus_app_role.sql needs PostgreSQL 16 or later (server_version_num %)', current_setting('server_version_num');
  end if;
  foreach r in array array['anon', 'authenticated', 'service_role'] loop
    if not pg_has_role(current_user, r, 'MEMBER WITH ADMIN OPTION') then
      raise exception 'run as a role with ADMIN on % (neondb_owner after the baseline migration), not %', r, current_user;
    end if;
  end loop;
end $$;

create role gymplus_app login;

-- SET only, no INHERIT: the role itself holds no table privileges and must
-- `set local role` per request (src/server/db-context.ts), so RLS applies.
grant anon, authenticated, service_role to gymplus_app with inherit false, set true;

do $$ begin
  execute format('grant connect on database %I to gymplus_app', current_database());
end $$;

-- Self-check: no superuser, CREATEROLE, CREATEDB or BYPASSRLS of its own,
-- member of exactly the three request roles (SET true, INHERIT false, no ADMIN),
-- and only service_role among them may bypass RLS.
do $$
declare
  bad text;
begin
  select string_agg(problem, '; ') into bad from (
    select 'role has an elevated attribute' as problem
      from pg_roles where rolname = 'gymplus_app' and (rolsuper or rolcreaterole or rolcreatedb or rolbypassrls or rolreplication)
    union all
    select 'unexpected membership ' || r.rolname || ' (inherit=' || m.inherit_option || ', set=' || m.set_option || ', admin=' || m.admin_option || ')'
      from pg_auth_members m join pg_roles r on r.oid = m.roleid
     where m.member = 'gymplus_app'::regrole
       and not (r.rolname in ('anon', 'authenticated', 'service_role') and m.set_option and not m.inherit_option and not m.admin_option)
    union all
    select 'request role ' || rolname || ' has BYPASSRLS'
      from pg_roles where rolname in ('anon', 'authenticated') and rolbypassrls
    union all
    select 'missing SET grant on ' || want
      from unnest(array['anon', 'authenticated', 'service_role']) want
     where not exists (select 1 from pg_auth_members m join pg_roles r on r.oid = m.roleid
                        where m.member = 'gymplus_app'::regrole and r.rolname = want and m.set_option)
  ) p;
  if bad is not null then
    raise exception 'gymplus_app is not least-privilege: %', bad;
  end if;
end $$;
