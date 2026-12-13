// Neon smoke (ADR 0006 §8): proves on real Lakebase Postgres 16 with Managed
// Neon Auth that the platform baseline, RLS request roles, Neon Auth identity
// registration and the W5 safety rails behave. Uses db/migrations/*.sql only
// (NO test shim, NO seeds).
//
//   NEON_SMOKE_DATABASE_URL=... npm run neon:smoke                    # checks an already-migrated DEV branch
//   NEON_SMOKE_DATABASE_URL=... NEON_SMOKE_APPLY=1 npm run neon:smoke # empty DEV branch: apply, then check
//
// Inject the URL at runtime (`neon connection-string <dev-branch>`); never write it to the repo.
// Fails closed, and never reports "applied" unless every migration is:
//   * Neon Auth missing on the branch -> FAIL before anything is applied;
//   * schema partially applied (the migration ledger, scripts/lib/migrations.ts,
//     finds some migrations but not all) -> FAIL, lists what is missing, applies nothing;
//   * empty schema -> applies only with NEON_SMOKE_APPLY=1, so pointing it at an
//     unmigrated branch by mistake (production) changes nothing.
// Prints only check lines, never the URL.
import pg from 'pg';
import { applyFiles, migrationFiles } from './lib/db.ts';
import { migrationLedger } from './lib/migrations.ts';
import { withCaller } from '../src/server/db-context.ts';

const url = process.env.NEON_SMOKE_DATABASE_URL;
if (!url) throw new Error('NEON_SMOKE_DATABASE_URL is not set (inject it with `neon connection-string`, never commit it)');
const check = (ok: boolean, what: string): void => {
  console.log(`${ok ? 'ok  ' : 'FAIL'} ${what}`);
  if (!ok) process.exitCode = 1;
};

async function main(c: pg.Client): Promise<void> {
  const { rows: [pre] } = await c.query<{ auth: boolean }>(
    `select to_regclass('neon_auth."user"') is not null and to_regclass('neon_auth.account') is not null as auth`);
  check(pre!.auth, 'Managed Neon Auth is enabled on this branch (neon_auth."user" and neon_auth.account exist)');
  if (!pre!.auth) {
    console.log('stop: nothing applied; enable Neon Auth on the branch first (OPERATIONS §3)');
    return;
  }

  const files = migrationFiles();
  let ledger = await migrationLedger(c, files);
  if (ledger.state === 'partial') {
    check(false, `schema is PARTIALLY applied: ${ledger.applied.length}/${files.length} migrations present, missing ${ledger.missing.join(', ')}`);
    console.log('stop: nothing applied; finish the deploy (OPERATIONS §3) or recreate the dev branch');
    return;
  }
  if (ledger.state === 'empty') {
    if (process.env.NEON_SMOKE_APPLY !== '1') {
      check(false, 'schema is empty; refusing to apply migrations without NEON_SMOKE_APPLY=1 (dev branches only)');
      return;
    }
    await applyFiles(url!, files, () => undefined);
    ledger = await migrationLedger(c, files);
    check(ledger.state === 'complete', `all ${files.length} migrations applied in order${ledger.missing.length ? ` (missing ${ledger.missing.join(', ')})` : ''}`);
    if (ledger.state !== 'complete') return;
  } else {
    check(true, `all ${files.length} migrations already applied (ledger complete)`);
  }

  const { rows: [cfg] } = await c.query<{ enabled: boolean | null }>(
    `select (select (email_and_password ->> 'enabled')::boolean from neon_auth.project_config limit 1) as enabled`).catch(() => ({ rows: [{ enabled: null }] }));
  console.log(cfg?.enabled === false ? 'ok   email/password sign-in is disabled on this branch'
    : `warn email/password sign-in is ${cfg?.enabled === true ? 'ENABLED' : 'unknown'} on this branch: disable it before production (M-NEON-AUTH)`);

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
  const { rows: [someone] } = await c.query<{ id: string }>(
    `select u.id from neon_auth."user" u where u.banned is not true and u."emailVerified" is true
        and not exists (select 1 from neon_auth.account a where a."userId" = u.id and a."providerId" = 'credential') limit 1`);
  const { rows: [squatter] } = await c.query<{ id: string }>(
    `select u.id from neon_auth."user" u where u."emailVerified" is not true
        or exists (select 1 from neon_auth.account a where a."userId" = u.id and a."providerId" = 'credential') limit 1`);
  const ghost = '99999999-0000-4000-8000-000000000999';
  const registered = await withCaller(c, { kind: 'service' }, async (t) => ({
    ghost: (await t.query<{ ok: boolean }>('select private.register_identity($1) as ok', [ghost])).rows[0]!.ok,
    real: someone ? (await t.query<{ ok: boolean }>('select private.register_identity($1) as ok', [someone.id])).rows[0]!.ok : null,
    squatter: squatter ? (await t.query<{ ok: boolean }>('select private.register_identity($1) as ok', [squatter.id])).rows[0]!.ok : null,
  }), { rollback: true });
  check(registered.ghost === false, 'an id unknown to Neon Auth is not registered');
  if (registered.real === null) console.log('skip a real Neon Auth user is registered (branch has no users)');
  else check(registered.real === true, 'a real, email-verified, password-less Neon Auth user id is registered (id only, rolled back)');
  if (registered.squatter === null) console.log('skip an unverified or password Neon Auth user is refused (branch has none)');
  else check(registered.squatter === false, 'an unverified or password Neon Auth user is refused');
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
}

const c = new pg.Client({ connectionString: url });
await c.connect();
try {
  await main(c);
} finally {
  await c.end();
}
