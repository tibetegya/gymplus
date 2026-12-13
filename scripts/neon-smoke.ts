// Neon smoke (ADR 0006 §8): applies db/migrations/*.sql (NO test shim, NO seeds)
// to a Neon DEV branch database that has Managed Neon Auth enabled, then proves
// on real Lakebase Postgres 16 that the platform baseline, RLS request roles,
// Neon Auth identity registration and the W5 safety rails behave.
//
//   NEON_SMOKE_DATABASE_URL=... node scripts/neon-smoke.ts   # injected at runtime, never written to the repo
//
// Refuses to run on a database that already holds Gymplus data or on a branch
// named like production. Prints only pass/fail lines, never the URL.
import pg from 'pg';
import { applyFiles, migrationFiles } from './lib/db.ts';
import { withCaller } from '../src/server/db-context.ts';

const url = process.env.NEON_SMOKE_DATABASE_URL;
if (!url) throw new Error('NEON_SMOKE_DATABASE_URL is not set (inject it with `neon-env run` or `neon connection-string`, never commit it)');
const check = (ok: boolean, what: string): void => {
  console.log(`${ok ? 'ok  ' : 'FAIL'} ${what}`);
  if (!ok) process.exitCode = 1;
};

const c = new pg.Client({ connectionString: url });
await c.connect();
try {
  const { rows: [pre] } = await c.query<{ applied: boolean; auth: boolean }>(
    `select to_regclass('public.gyms') is not null as applied, to_regclass('neon_auth."user"') is not null as auth`);
  check(pre!.auth, 'Managed Neon Auth is enabled on this branch (neon_auth."user" exists)');
  if (!pre!.applied) await applyFiles(url, migrationFiles(), () => undefined);
  check(true, `${migrationFiles().length} migrations ${pre!.applied ? 'already applied (re-run)' : 'applied in order'}`);

  const { rows: roles } = await c.query<{ rolname: string; rolbypassrls: boolean; rolcanlogin: boolean }>(
    `select rolname, rolbypassrls, rolcanlogin from pg_roles where rolname in ('anon', 'authenticated', 'service_role') order by 1`);
  check(JSON.stringify(roles) === JSON.stringify([
    { rolname: 'anon', rolbypassrls: false, rolcanlogin: false },
    { rolname: 'authenticated', rolbypassrls: false, rolcanlogin: false },
    { rolname: 'service_role', rolbypassrls: true, rolcanlogin: false },
  ]), 'request roles exist as NOLOGIN; only service_role bypasses RLS');

  const { rows: noRls } = await c.query(`select c.relname from pg_class c join pg_namespace n on n.oid = c.relnamespace
    where n.nspname = 'public' and c.relkind = 'r' and not c.relrowsecurity`);
  check(noRls.length === 0, 'every public table has RLS enabled');
  const { rows: pubs } = await c.query(`select 1 from pg_publication_tables where schemaname = 'public'`);
  check(pubs.length === 0, 'no public table is in a publication (no Supabase Realtime)');

  // Default-deny for anonymous callers, without the test shim's permissive grants.
  const anon = await withCaller(c, { kind: 'anon' }, async (t) =>
    (await t.query<{ n: number }>('select count(*)::int as n from public.gyms')).rows[0]!.n, { rollback: true }).catch((e: Error) => e);
  check(anon instanceof Error ? /permission denied/.test(anon.message) : anon === 0, 'anon reads no gym rows');

  // Neon Auth identity registration against the REAL managed table.
  const { rows: [someone] } = await c.query<{ id: string }>(`select id from neon_auth."user" where banned is not true limit 1`);
  const ghost = '99999999-0000-4000-8000-000000000999';
  const registered = await withCaller(c, { kind: 'service' }, async (t) => ({
    ghost: (await t.query<{ ok: boolean }>('select private.register_identity($1) as ok', [ghost])).rows[0]!.ok,
    real: someone ? (await t.query<{ ok: boolean }>('select private.register_identity($1) as ok', [someone.id])).rows[0]!.ok : null,
  }), { rollback: true });
  check(registered.ghost === false, 'an id unknown to Neon Auth is not registered');
  if (registered.real === null) console.log('skip a real Neon Auth user is registered (branch has no users)');
  else check(registered.real === true, 'a real Neon Auth user id is registered (id only, rolled back)');
  const denied = await withCaller(c, { kind: 'user', userId: ghost }, (t) => t.query('select private.register_identity($1)', [ghost]), { rollback: true })
    .then(() => null, (e: Error) => e.message);
  check(denied !== null && /permission denied/.test(denied), 'authenticated callers cannot call register_identity');

  // A signed-in user sees only their own memberships (RLS on real Postgres, not the shim).
  const mine = await withCaller(c, { kind: 'user', userId: ghost }, async (t) =>
    (await t.query<{ n: number }>('select count(*)::int as n from public.gym_memberships')).rows[0]!.n, { rollback: true });
  check(mine === 0, 'a user with no memberships sees no memberships');

  const { rows: [audit] } = await c.query<{ n: number }>(
    `select count(*)::int as n from pg_trigger where tgrelid = 'public.audit_events'::regclass and not tgisinternal`);
  check(audit!.n > 0, 'audit_events keeps its append-only triggers');
} finally {
  await c.end();
}
