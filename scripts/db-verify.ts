// W5 migration-ordering and backup/restore verification (reproducible, local or CI).
//
//   npm run db:verify                       # disposable postgres:16-alpine via docker
//   DATABASE_URL=postgres://... npm run db:verify   # an existing server (superuser)
//
// 1. Static migration checks (naming, strict ordering, RLS + revoke rules,
//    no destructive statements): scripts/lib/migrations.ts.
// 2. Builds gymplus_verify_src from an EMPTY database by applying the shim and
//    then each migration on its own, in filename order (proves every migration
//    applies on top of exactly its predecessors), then the test fixture seeds
//    and the W5 rehearsal seed (data in every ledger).
// 3. pg_dump -Fc of that database, pg_restore into an empty gymplus_verify_restore.
// 4. Compares the two databases: every table's row count and content digest
//    (public, private, sales, auth), and a schema digest of policies, RLS flags,
//    grants, triggers (and whether they are enabled) and function bodies.
//    Then proves the restored copy still enforces the append-only audit trail
//    and still answers private.pilot_metrics identically.
// Prints a JSON report (sizes, timings, digests) and exits 1 on any mismatch.
// The verify databases are dropped afterwards. Never point this at production:
// it creates and drops databases on the target server.
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import pg from 'pg';
import {
  applyFiles, dropDatabase, maskUrl, migrationFiles, openServer, recreateDatabase, REHEARSAL_SEED,
  root, seedFiles, SHIM_FILE, waitForServer, type Server,
} from './lib/db.ts';
import { checkMigrationFiles } from './lib/migrations.ts';

const SRC = 'gymplus_verify_src';
const DST = 'gymplus_verify_restore';
const quiet = () => undefined;

interface Fingerprint {
  tables: Record<string, { rows: number; digest: string }>;
  schema: string;
  schemaLines: string[];
}

async function fingerprint(url: string): Promise<Fingerprint> {
  const c = new pg.Client({ connectionString: url });
  await c.connect();
  try {
    const { rows: tables } = await c.query<{ s: string; t: string }>(
      `select table_schema as s, table_name as t from information_schema.tables
        where table_type = 'BASE TABLE' and table_schema in ('public', 'private', 'sales', 'auth')
        order by 1, 2`,
    );
    const out: Fingerprint['tables'] = {};
    for (const { s, t } of tables) {
      const { rows } = await c.query<{ n: string; d: string }>(
        `select count(*) as n, md5(coalesce(string_agg(x::text, E'\\n' order by x::text), '')) as d from "${s}"."${t}" x`,
      );
      out[`${s}.${t}`] = { rows: Number(rows[0]!.n), digest: rows[0]!.d };
    }
    const { rows: schema } = await c.query<{ line: string }>(`
      select line from (
        select format('policy %s.%s %s %s %s %s %s', schemaname, tablename, policyname, cmd, roles, qual, with_check) as line from pg_policies
        union all
        -- An explicit owner-only ACL and a NULL (default) ACL mean the same; pg_restore writes the latter.
        select format('rel %s.%s rls=%s force=%s acl=%s', n.nspname, c.relname, c.relrowsecurity, c.relforcerowsecurity,
                      nullif(c.relacl, acldefault(case when c.relkind = 'S' then 's' else 'r' end::"char", c.relowner)))
          from pg_class c join pg_namespace n on n.oid = c.relnamespace
         where n.nspname in ('public', 'private', 'sales', 'auth') and c.relkind in ('r', 'v', 'S')
        union all
        select format('trigger %s %s enabled=%s %s', t.tgrelid::regclass, t.tgname, t.tgenabled, pg_get_triggerdef(t.oid))
          from pg_trigger t where not t.tgisinternal
        union all
        select format('fn %s.%s(%s) secdef=%s acl=%s src=%s', n.nspname, p.proname, pg_get_function_identity_arguments(p.oid), p.prosecdef, p.proacl, md5(p.prosrc))
          from pg_proc p join pg_namespace n on n.oid = p.pronamespace
         where n.nspname in ('public', 'private', 'sales', 'auth')
        union all
        select format('pub %s %s', pubname, schemaname || '.' || tablename) from pg_publication_tables
      ) lines order by line`);
    const schemaLines = schema.map((r) => r.line);
    return { tables: out, schema: createHash('md5').update(schemaLines.join('\n')).digest('hex'), schemaLines };
  } finally {
    await c.end();
  }
}

/** Runs pg_dump/pg_restore: inside our container, else same-major local binaries, else the same-major postgres image on the host network. */
function pgTool(server: Server, serverMajor: number, tool: 'pg_dump' | 'pg_restore', args: string[], hostDir: string): void {
  if (server.containerId) {
    execFileSync('docker', ['exec', server.containerId, tool, '-U', 'postgres', ...args], { stdio: ['ignore', 'ignore', 'inherit'] });
    return;
  }
  // Use a local client only when its major matches the server's. A newer pg_dump
  // writes settings an older server rejects on restore (e.g. 17's transaction_timeout).
  let localMajor: number;
  try {
    localMajor = Number(/(\d+)(?:\.\d+)?/.exec(execFileSync(tool, ['--version'], { encoding: 'utf8' }))?.[1] ?? 0);
  } catch {
    localMajor = 0;
  }
  if (localMajor === serverMajor) {
    execFileSync(tool, args, { stdio: ['ignore', 'ignore', 'inherit'] });
  } else {
    execFileSync('docker', ['run', '--rm', '--network', 'host', '-v', `${hostDir}:${hostDir}`, `postgres:${serverMajor}-alpine`, tool, ...args], {
      stdio: ['ignore', 'ignore', 'inherit'],
    });
  }
}

async function main(): Promise<number> {
  const report: Record<string, unknown> = {};
  const failures: string[] = [];

  // 1. Static checks.
  const problems = checkMigrationFiles(migrationFiles());
  report.migrations = migrationFiles().map((f) => f.slice(root.length));
  report.static_problems = problems;
  if (problems.length) failures.push(`${problems.length} static migration problem(s)`);

  const server = openServer();
  const workDir = mkdtempSync(join(tmpdir(), 'gymplus-verify-'));
  try {
    await waitForServer(server.url);
    report.server = maskUrl(server.url);
    const probe = new pg.Client({ connectionString: server.url });
    await probe.connect();
    const serverMajor = Math.floor(Number((await probe.query<{ v: string }>("select current_setting('server_version_num') as v")).rows[0]!.v) / 10_000);
    await probe.end();
    report.server_major = serverMajor;

    // 2. Build from empty, one migration at a time.
    const srcUrl = await recreateDatabase(server.url, SRC);
    await applyFiles(srcUrl, [SHIM_FILE], quiet);
    const steps: { file: string; ms: number }[] = [];
    for (const file of migrationFiles()) {
      const started = Date.now();
      await applyFiles(srcUrl, [file], quiet);
      steps.push({ file: file.slice(root.length), ms: Date.now() - started });
    }
    report.migration_steps = steps;
    await applyFiles(srcUrl, [...seedFiles(), REHEARSAL_SEED], quiet);

    // 3. Backup and restore.
    const dumpFile = server.containerId ? '/tmp/gymplus_verify.dump' : join(workDir, 'gymplus_verify.dump');
    const dumpTarget = server.containerId ? ['-d', SRC] : [`--dbname=${srcUrl}`];
    let started = Date.now();
    pgTool(server, serverMajor, 'pg_dump', ['--format=custom', '--file', dumpFile, ...dumpTarget], workDir);
    report.dump_ms = Date.now() - started;
    report.dump_bytes = server.containerId
      ? Number(execFileSync('docker', ['exec', server.containerId, 'stat', '-c', '%s', dumpFile], { encoding: 'utf8' }).trim())
      : statSync(dumpFile).size;

    const dstUrl = await recreateDatabase(server.url, DST);
    const restoreTarget = server.containerId ? ['-d', DST] : [`--dbname=${dstUrl}`];
    started = Date.now();
    pgTool(server, serverMajor, 'pg_restore', ['--exit-on-error', ...restoreTarget, dumpFile], workDir);
    report.restore_ms = Date.now() - started;

    // 4. Compare.
    const [a, b] = [await fingerprint(srcUrl), await fingerprint(dstUrl)];
    const tableNames = [...new Set([...Object.keys(a.tables), ...Object.keys(b.tables)])].sort();
    const mismatched = tableNames.filter((t) => JSON.stringify(a.tables[t]) !== JSON.stringify(b.tables[t]));
    report.tables_compared = tableNames.length;
    report.rows_compared = Object.values(a.tables).reduce((n, t) => n + t.rows, 0);
    report.ledger_rows = Object.fromEntries(
      ['public.audit_events', 'public.access_decisions', 'public.reception_events', 'public.workout_events', 'public.device_switches']
        .map((t) => [t, a.tables[t]?.rows ?? null]),
    );
    report.schema_digest = { source: a.schema, restored: b.schema };
    if (mismatched.length) failures.push(`table content differs after restore: ${mismatched.join(', ')}`);
    if (a.schema !== b.schema) {
      const onlyA = a.schemaLines.filter((l) => !b.schemaLines.includes(l));
      const onlyB = b.schemaLines.filter((l) => !a.schemaLines.includes(l));
      report.schema_diff = { source_only: onlyA.slice(0, 20), restored_only: onlyB.slice(0, 20) };
      failures.push('schema digest (policies/grants/triggers/functions) differs after restore');
    }
    for (const t of ['public.access_decisions', 'public.reception_events', 'public.workout_events', 'public.audit_events']) {
      if (!a.tables[t]?.rows) failures.push(`${t} is empty in the source; the rehearsal seed should populate it`);
    }

    const dst = new pg.Client({ connectionString: dstUrl });
    await dst.connect();
    try {
      try {
        await dst.query(`update public.audit_events set action = 'tampered.row' where true`);
        failures.push('restored audit_events accepted an UPDATE (append-only trigger missing)');
      } catch (error) {
        report.restored_append_only = /append-only/.test((error as Error).message);
        if (!report.restored_append_only) failures.push(`unexpected error probing append-only: ${(error as Error).message}`);
      }
      const metricsSql = `select private.pilot_metrics('f1aaaaaa-0000-4000-8000-000000000001', now() - interval '1 day', now() + interval '1 day') as m`;
      const src = new pg.Client({ connectionString: srcUrl });
      await src.connect();
      const [m1, m2] = [(await src.query(metricsSql)).rows[0].m, (await dst.query(metricsSql)).rows[0].m];
      await src.end();
      const strip = (m: Record<string, unknown>) => JSON.stringify({ ...m, window: null });
      report.restored_metrics_equal = strip(m1) === strip(m2);
      if (!report.restored_metrics_equal) failures.push('pilot_metrics differ between source and restored database');
    } finally {
      await dst.end();
    }
  } finally {
    await dropDatabase(server.url, SRC).catch(() => undefined);
    await dropDatabase(server.url, DST).catch(() => undefined);
    rmSync(workDir, { recursive: true, force: true });
    server.stop();
  }

  report.result = failures.length ? 'FAILED' : 'OK';
  report.failures = failures;
  console.log(JSON.stringify(report, null, 2));
  return failures.length ? 1 : 0;
}

process.exitCode = await main();
