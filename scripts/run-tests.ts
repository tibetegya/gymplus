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
//        --rehearsal   (with --reset-only: also apply supabase/pilot/rehearsal_seed.sql,
//                       the W5 two-gym receptionist rehearsal data; never production)
import { spawnSync } from 'node:child_process';
import pg from 'pg';
import {
  applyFiles, maskUrl, openServer, recreateDatabase, REHEARSAL_SEED, root, testSchemaFiles, waitForServer,
} from './lib/db.ts';

const resetOnly = process.argv.includes('--reset-only');
const rehearsal = process.argv.includes('--rehearsal');
const TEST_DB = 'gymplus_test';
const TEMPLATE_DB = 'gymplus_template';

async function main(): Promise<number> {
  if (rehearsal && !resetOnly) {
    console.error('--rehearsal is only valid with --reset-only (npm run db:reset -- --rehearsal)');
    return 2;
  }
  const server = openServer();
  try {
    await waitForServer(server.url);
    const admin = new pg.Client({ connectionString: server.url });
    await admin.connect();
    // Leftover per-file clones from an interrupted run.
    const stale = await admin.query<{ datname: string }>(`select datname from pg_database where datname like 'gymplus_clone_%'`);
    for (const { datname } of stale.rows) await admin.query(`drop database if exists ${datname} with (force)`);
    await admin.end();

    const testUrl = await recreateDatabase(server.url, TEST_DB);
    const templateUrl = await recreateDatabase(server.url, TEMPLATE_DB);
    await applyFiles(testUrl, rehearsal ? [...testSchemaFiles(), REHEARSAL_SEED] : testSchemaFiles());
    await applyFiles(templateUrl, testSchemaFiles());
    if (resetOnly) {
      console.log(`database ready: ${maskUrl(testUrl)}`);
      return 0;
    }

    const result = spawnSync(process.execPath, ['--test', 'tests/**/*.test.ts'], {
      cwd: root,
      stdio: 'inherit',
      env: { ...process.env, TEST_DATABASE_URL: testUrl, TEST_ADMIN_DATABASE_URL: server.url, TEST_TEMPLATE_DB: TEMPLATE_DB },
    });
    return result.status ?? 1;
  } finally {
    if (!resetOnly) server.stop();
  }
}

process.exitCode = await main();
