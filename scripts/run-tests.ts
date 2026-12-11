// Runs the full suite: applies supabase/tests/supabase_shim.sql, every migration
// and every seed file (filename order) to a fresh database, then runs `node --test`.
// The same schema is also built into a template database that tests needing
// committed writes (W2 API flows) clone per test file (tests/helpers/fresh-db.ts),
// so they never disturb the rolled-back W1 suite running in parallel.
//
// DATABASE_URL set   -> use that server (CI service container, local Postgres).
// DATABASE_URL unset -> start a disposable postgres:16-alpine container via docker.
//
// Flags: --reset-only  (apply schema + seed, skip tests; keeps the container running)
import { execFileSync, spawnSync } from 'node:child_process';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import pg from 'pg';

const root = new URL('..', import.meta.url).pathname;
const resetOnly = process.argv.includes('--reset-only');
const TEST_DB = 'gymplus_test';
const TEMPLATE_DB = 'gymplus_template';

function startContainer(): { url: string; stop: () => void } {
  const id = execFileSync(
    'docker',
    ['run', '-d', '--rm', '-e', 'POSTGRES_PASSWORD=postgres', '-p', '127.0.0.1::5432', 'postgres:16-alpine'],
    { encoding: 'utf8' },
  ).trim();
  const port = execFileSync('docker', ['port', id, '5432/tcp'], { encoding: 'utf8' }).trim().split(':').pop();
  return {
    url: `postgres://postgres:postgres@127.0.0.1:${port}/postgres`,
    stop: () => {
      execFileSync('docker', ['stop', id], { stdio: 'ignore' });
    },
  };
}

async function waitForServer(url: string): Promise<void> {
  const deadline = Date.now() + 60_000;
  for (;;) {
    const client = new pg.Client({ connectionString: url });
    try {
      await client.connect();
      await client.query('select 1');
      await client.end();
      return;
    } catch (error) {
      await client.end().catch(() => undefined);
      if (Date.now() > deadline) throw error;
      await new Promise((resolve) => setTimeout(resolve, 500));
    }
  }
}

function withDatabase(url: string, database: string): string {
  const parsed = new URL(url);
  parsed.pathname = `/${database}`;
  return parsed.toString();
}

async function applySql(url: string): Promise<void> {
  const files = [
    join(root, 'supabase/tests/supabase_shim.sql'),
    ...readdirSync(join(root, 'supabase/migrations'))
      .filter((name) => name.endsWith('.sql'))
      .sort()
      .map((name) => join(root, 'supabase/migrations', name)),
    ...readdirSync(join(root, 'supabase/seed'))
      .filter((name) => name.endsWith('.sql'))
      .sort()
      .map((name) => join(root, 'supabase/seed', name)),
  ];
  const client = new pg.Client({ connectionString: url });
  await client.connect();
  try {
    for (const file of files) {
      try {
        await client.query(readFileSync(file, 'utf8'));
      } catch (error) {
        throw new Error(`Failed applying ${file}: ${(error as Error).message}`, { cause: error });
      }
      console.log(`applied ${file.slice(root.length)}`);
    }
  } finally {
    await client.end();
  }
}

async function main(): Promise<number> {
  const container = process.env.DATABASE_URL ? null : startContainer();
  const adminUrl = process.env.DATABASE_URL ?? container!.url;
  try {
    await waitForServer(adminUrl);
    const admin = new pg.Client({ connectionString: adminUrl });
    await admin.connect();
    // Leftover per-file clones from an interrupted run.
    const stale = await admin.query<{ datname: string }>(`select datname from pg_database where datname like 'gymplus_clone_%'`);
    for (const { datname } of stale.rows) await admin.query(`drop database if exists ${datname} with (force)`);
    for (const db of [TEST_DB, TEMPLATE_DB]) {
      await admin.query(`drop database if exists ${db} with (force)`);
      await admin.query(`create database ${db}`);
    }
    await admin.end();

    const testUrl = withDatabase(adminUrl, TEST_DB);
    await applySql(testUrl);
    await applySql(withDatabase(adminUrl, TEMPLATE_DB));
    if (resetOnly) {
      console.log(`database ready: ${testUrl.replace(/:[^:@/]+@/, ':***@')}`);
      return 0;
    }

    const result = spawnSync(process.execPath, ['--test', 'tests/**/*.test.ts'], {
      cwd: root,
      stdio: 'inherit',
      env: { ...process.env, TEST_DATABASE_URL: testUrl, TEST_ADMIN_DATABASE_URL: adminUrl, TEST_TEMPLATE_DB: TEMPLATE_DB },
    });
    return result.status ?? 1;
  } finally {
    if (container && !resetOnly) container.stop();
  }
}

process.exitCode = await main();
