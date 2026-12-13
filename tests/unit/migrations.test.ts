// W5 migration ordering and deployment-rule checks (static; the database-level
// proof is `npm run db:verify`, which also runs in CI).
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, describe, test } from 'node:test';
import { migrationFiles, seedFiles } from '../../scripts/lib/db.ts';
import { checkMigrationFiles, MIGRATION_MARKERS, migrationKey } from '../../scripts/lib/migrations.ts';

const dir = mkdtempSync(join(tmpdir(), 'gymplus-mig-'));
after(() => rmSync(dir, { recursive: true, force: true }));
const file = (name: string, sql: string) => {
  const path = join(dir, name);
  writeFileSync(path, sql);
  return path;
};

const GOOD_TABLE = `create table public.things (id uuid primary key);
alter table public.things enable row level security;
revoke all on public.things from public, anon, authenticated, service_role;`;

describe('repository migrations', () => {
  test('are uniquely and strictly ordered, and follow the RLS/revoke/no-destructive rules', () => {
    const files = migrationFiles();
    assert.ok(files.length >= 6);
    assert.deepEqual(checkMigrationFiles(files), []);
  });

  test('the Neon platform baseline sorts first, Neon identity last, and every unit has exactly one migration in delivery order', () => {
    const names = migrationFiles().map((f) => f.split('/').pop()!);
    assert.deepEqual(names.map((n) => n.replace(/^\d{14}_/, '').replace(/\.sql$/, '')), [
      'platform_baseline', 'w1_foundation', 'p1_sales_leads', 'w2_onboarding', 'w3_workouts', 'w4_reception_access', 'w5_pilot_hardening', 'neon_identity',
    ]);
  });

  test('every migration has a ledger marker (neon:smoke tells partial from complete)', () => {
    for (const file of migrationFiles()) assert.ok(MIGRATION_MARKERS[migrationKey(file)], `${file} has no MIGRATION_MARKERS entry`);
  });

  test('seeds never create schema (they are fixtures, not migrations)', async () => {
    const { readFileSync } = await import('node:fs');
    for (const seed of seedFiles()) assert.doesNotMatch(readFileSync(seed, 'utf8'), /create (table|function|policy)/i, seed);
  });
});

describe('the checker catches', () => {
  test('bad names, duplicate or out-of-order timestamps and impossible dates', () => {
    const problems = checkMigrationFiles([
      file('20261301000000_bad_month.sql', ''),
      file('20261211000000_a.sql', ''),
      file('20261211000000_b.sql', ''),
      file('20261210000000_older.sql', ''),
      file('w9_no_timestamp.sql', ''),
    ]).map((p) => `${p.file}: ${p.problem}`);
    assert.ok(problems.some((p) => p.includes('20261301000000') && p.includes('valid UTC')));
    assert.ok(problems.some((p) => p.includes('20261211000000_b.sql') && p.includes('used by another')));
    assert.ok(problems.some((p) => p.includes('20261210000000_older.sql') && p.includes('out of order')));
    assert.ok(problems.some((p) => p.includes('w9_no_timestamp.sql') && p.includes('name must be')));
  });

  test('a table without RLS or without the default-privilege revoke', () => {
    assert.deepEqual(checkMigrationFiles([file('20270101000000_ok.sql', GOOD_TABLE)]), []);
    const noRls = checkMigrationFiles([file('20270101000001_no_rls.sql', 'create table public.x (id int);\nrevoke all on public.x from public, anon;')]);
    assert.match(noRls[0]!.problem, /enable row level security/);
    const noRevoke = checkMigrationFiles([file('20270101000002_no_revoke.sql', 'create table public.y (id int);\nalter table public.y enable row level security;')]);
    assert.match(noRevoke[0]!.problem, /revoke all/);
  });

  test('a SECURITY DEFINER function left executable by PUBLIC, and destructive statements', () => {
    const fn = checkMigrationFiles([file('20270101000003_fn.sql', `create function private.f() returns int language sql security definer set search_path = '' as $$ select 1 $$;`)]);
    assert.match(fn[0]!.problem, /SECURITY DEFINER private\.f/);
    const fixed = checkMigrationFiles([file('20270101000004_fn_ok.sql', `create function private.g() returns int language sql security definer set search_path = '' as $$ select 1 $$;
revoke all on function private.g() from public, anon, authenticated;`)]);
    assert.deepEqual(fixed, []);
    const destructive = checkMigrationFiles([file('20270101000005_drop.sql', 'drop table public.gyms;\ntruncate public.audit_events;\nalter table public.gyms drop column tier;')]);
    assert.equal(destructive.length, 3);
    // A trigger that *guards against* truncate is fine.
    assert.deepEqual(checkMigrationFiles([file('20270101000006_guard.sql', 'create trigger t before truncate on public.x for each statement execute function private.reject_mutation();')]), []);
  });
});
