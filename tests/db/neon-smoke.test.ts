// ADR 0006 §3/§8 regression: the Neon Auth prerequisite is checked by the FIRST
// migration (nothing is committed without it), and `npm run neon:smoke` never
// reports "applied" for a missing-auth or partially applied schema. Runs the real
// script against scratch databases on the test server (shim = Neon Auth stand-in).
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { after, describe, test } from 'node:test';
import pg from 'pg';
import { applyFiles, dropDatabase, migrationFiles, recreateDatabase, root, SHIM_FILE } from '../../scripts/lib/db.ts';
import { migrationLedger } from '../../scripts/lib/migrations.ts';

const adminUrl = process.env.TEST_ADMIN_DATABASE_URL;
if (!adminUrl) throw new Error('TEST_ADMIN_DATABASE_URL not set. Run `npm test`.');
const created: string[] = [];
after(async () => {
  for (const name of created) await dropDatabase(adminUrl, name);
});

async function scratch(files: readonly string[]): Promise<string> {
  const name = `gymplus_clone_smoke_${process.pid}_${randomBytes(3).toString('hex')}`;
  created.push(name);
  const url = await recreateDatabase(adminUrl!, name);
  await applyFiles(url, files, () => undefined);
  return url;
}

function smoke(url: string, apply = false): { status: number | null; out: string } {
  const env = { ...process.env, NEON_SMOKE_DATABASE_URL: url, NEON_SMOKE_APPLY: apply ? '1' : '' };
  const r = spawnSync(process.execPath, ['scripts/neon-smoke.ts'], { cwd: root, env, encoding: 'utf8' });
  return { status: r.status, out: `${r.stdout}${r.stderr}` };
}

async function rows(url: string, sql: string): Promise<unknown[]> {
  const c = new pg.Client({ connectionString: url });
  await c.connect();
  try {
    return (await c.query(sql)).rows;
  } finally {
    await c.end();
  }
}

const APPLIED = /migrations applied|already applied/;
const files = migrationFiles();

describe('Neon Auth prerequisite and partial application', () => {
  test('without Neon Auth the FIRST migration fails and commits nothing; smoke fails before applying anything', async () => {
    const url = await scratch([]);
    await assert.rejects(applyFiles(url, files, () => undefined), /platform_baseline[\s\S]*enable Neon Auth/);
    assert.deepEqual(await rows(url, `select nspname from pg_namespace where nspname in ('auth', 'private', 'sales')`), []);
    assert.deepEqual(await rows(url, `select 1 from pg_class where relname = 'gyms'`), []);
    const r = smoke(url, true);
    assert.equal(r.status, 1, r.out);
    assert.match(r.out, /FAIL Managed Neon Auth/);
    assert.match(r.out, /nothing applied/);
    assert.doesNotMatch(r.out, APPLIED, 'smoke must never report migrations as applied');
    assert.deepEqual(await rows(url, `select 1 from pg_class where relname = 'gyms'`), [], 'still nothing applied');
  });

  test('a partially applied schema is reported as partial (never "all applied") and smoke applies nothing', async () => {
    const url = await scratch([SHIM_FILE, ...files.slice(0, -1)]);
    const r = smoke(url, true);
    assert.equal(r.status, 1, r.out);
    assert.match(r.out, new RegExp(`FAIL schema is PARTIALLY applied: ${files.length - 1}/${files.length} migrations present, missing neon_identity`));
    assert.doesNotMatch(r.out, APPLIED);
    assert.deepEqual(await rows(url, `select 1 from pg_proc where proname = 'register_identity'`), [], 'the missing migration was not applied by smoke');
  });

  test('an empty schema is applied only with NEON_SMOKE_APPLY=1, then every check passes and a re-run sees a complete ledger', async () => {
    const url = await scratch([SHIM_FILE]);
    const refused = smoke(url);
    assert.equal(refused.status, 1, refused.out);
    assert.match(refused.out, /refusing to apply migrations without NEON_SMOKE_APPLY=1/);
    assert.deepEqual(await rows(url, `select 1 from pg_class where relname = 'gyms'`), []);

    const first = smoke(url, true);
    assert.equal(first.status, 0, first.out);
    assert.match(first.out, new RegExp(`ok   all ${files.length} migrations applied in order`));
    assert.doesNotMatch(first.out, /^FAIL/m);
    const again = smoke(url);
    assert.equal(again.status, 0, again.out);
    assert.match(again.out, /already applied \(ledger complete\)/);
  });

  test('the ledger tells empty, partial and complete apart', async () => {
    const c = async (url: string) => {
      const client = new pg.Client({ connectionString: url });
      await client.connect();
      try {
        return await migrationLedger(client, files);
      } finally {
        await client.end();
      }
    };
    assert.equal((await c(await scratch([SHIM_FILE]))).state, 'empty');
    const partial = await c(await scratch([SHIM_FILE, ...files.slice(0, 3)]));
    assert.deepEqual([partial.state, partial.applied.length], ['partial', 3]);
    assert.equal((await c(await scratch([SHIM_FILE, ...files]))).state, 'complete');
  });
});
