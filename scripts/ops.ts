// W5 operator commands (service_role over a direct database connection).
//
//   OPS_DATABASE_URL=postgres://... npm run ops -- metrics --gym <slug> [--from <ISO>] [--to <ISO>]
//   OPS_DATABASE_URL=postgres://... npm run ops -- purge
//   OPS_DATABASE_URL=postgres://... npm run ops -- erase --user <auth uuid> --ref <ticket-id> --ledger <file> --confirm
//   OPS_DATABASE_URL=postgres://... npm run ops -- erasures replay --ledger <file> --confirm
//   OPS_DATABASE_URL=postgres://... npm run ops -- erasures verify --ledger <file>
//
// `erase` appends to the off-database erasure ledger (--ledger or
// OPS_ERASURE_LEDGER) before touching the database. After any restore,
// `erasures replay` then `erasures verify` (exit 0) must run before writers
// restart; verify exits 1 while any erased member's data or access is back.
//
// Output is one JSON document on stdout plus one structured `ops.job` log line
// on stderr. Neither ever contains the connection URL, names, phones or ids
// beyond what the operator typed. Exit code 0 on success, 1 on failure, 2 on usage.
// See docs/runbooks/OPERATIONS.md for when to run each one.
import { parseArgs } from 'node:util';
import pg from 'pg';
import { createObservability, diagnose } from '../src/server/observability.ts';
import { pilotMetrics, purgeOperationalState, readErasureLedger, recordAndErase, replayErasures, verifyErasures } from '../src/server/ops.ts';

const USAGE = `usage:
  npm run ops -- metrics --gym <slug> [--from <ISO date>] [--to <ISO date>]   (default: last 7 days)
  npm run ops -- purge
  npm run ops -- erase --user <uuid> --ref <ticket-id> [--ledger <file>] --confirm
  npm run ops -- erasures replay [--ledger <file>] --confirm
  npm run ops -- erasures verify [--ledger <file>]
  (--ledger defaults to OPS_ERASURE_LEDGER; erase and erasures need one)`;

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const obs = createObservability({ sink: (record) => process.stderr.write(`${JSON.stringify(record)}\n`) });

async function main(): Promise<number> {
  const argv = process.argv.slice(2);
  const command = argv[0] === 'erasures' ? `erasures ${argv[1] ?? ''}`.trim() : argv[0];
  const rest = argv.slice(argv[0] === 'erasures' ? 2 : 1);
  const { values } = parseArgs({
    args: rest,
    options: {
      gym: { type: 'string' }, from: { type: 'string' }, to: { type: 'string' },
      user: { type: 'string' }, ref: { type: 'string' }, ledger: { type: 'string' }, confirm: { type: 'boolean', default: false },
    },
    strict: true,
  });
  const url = process.env.OPS_DATABASE_URL ?? process.env.DATABASE_URL;
  if (!url) {
    console.error('OPS_DATABASE_URL (or DATABASE_URL) is not set');
    return 2;
  }
  const ledger = values.ledger ?? process.env.OPS_ERASURE_LEDGER;
  if (command === 'erase' && (!values.user || !UUID.test(values.user) || !values.ref || !values.confirm || !ledger)) {
    console.error(`erase needs --user <uuid> --ref <ticket-id> --ledger <file> (or OPS_ERASURE_LEDGER) --confirm\n${USAGE}`);
    return 2;
  }
  if ((command === 'erasures replay' || command === 'erasures verify') && (!ledger || (command === 'erasures replay' && !values.confirm))) {
    console.error(`${command} needs --ledger <file> (or OPS_ERASURE_LEDGER)${command === 'erasures replay' ? ' and --confirm' : ''}\n${USAGE}`);
    return 2;
  }
  if (command === 'metrics' && !values.gym) {
    console.error(USAGE);
    return 2;
  }
  if (!['metrics', 'purge', 'erase', 'erasures replay', 'erasures verify'].includes(command ?? '')) {
    console.error(USAGE);
    return 2;
  }

  const pool = new pg.Pool({ connectionString: url, max: 2 });
  const started = performance.now();
  try {
    let result: unknown;
    let failed = false;
    if (command === 'metrics') {
      const to = values.to ? new Date(values.to) : new Date();
      const from = values.from ? new Date(values.from) : new Date(to.getTime() - 7 * 86_400_000);
      if (Number.isNaN(from.getTime()) || Number.isNaN(to.getTime())) {
        console.error('--from/--to must be ISO dates');
        return 2;
      }
      result = await pilotMetrics(pool, values.gym!, from, to);
    } else if (command === 'purge') {
      result = await purgeOperationalState(pool);
    } else if (command === 'erase') {
      result = await recordAndErase(pool, ledger!, values.user!, values.ref!);
    } else if (command === 'erasures replay') {
      const entries = readErasureLedger(ledger!);
      const replay = await replayErasures(pool, entries);
      const failures = await verifyErasures(pool, entries);
      failed = failures.length > 0;
      result = { ...replay, verified: entries.length - failures.length, failures };
    } else {
      const entries = readErasureLedger(ledger!);
      const failures = await verifyErasures(pool, entries);
      failed = failures.length > 0;
      result = { checked: entries.length, holding: entries.length - failures.length, failures };
    }
    console.log(JSON.stringify(result, null, 2));
    obs.emit('ops.job', { job: (command ?? '').replace(' ', '_'), outcome: failed ? 'failed' : 'ok', duration_ms: performance.now() - started }, failed ? 'error' : 'info');
    return failed ? 1 : 0;
  } catch (error) {
    const d = diagnose(error);
    obs.emit('ops.job', { job: (command ?? '').replace(' ', '_'), outcome: 'failed', duration_ms: performance.now() - started, detail: `${d.error_class} ${d.pg_code ?? ''} ${d.message}` }, 'error');
    return 1;
  } finally {
    await pool.end().catch(() => undefined);
  }
}

process.exitCode = await main();
