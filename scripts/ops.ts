// W5 operator commands (service_role over a direct database connection).
//
//   OPS_DATABASE_URL=postgres://... npm run ops -- metrics --gym <slug> [--from <ISO>] [--to <ISO>]
//   OPS_DATABASE_URL=postgres://... npm run ops -- purge
//   OPS_DATABASE_URL=postgres://... npm run ops -- erase --user <auth uuid> --ref <ticket-id> --confirm
//
// Output is one JSON document on stdout plus one structured `ops.job` log line
// on stderr. Neither ever contains the connection URL, names, phones or ids
// beyond what the operator typed. Exit code 0 on success, 1 on failure, 2 on usage.
// See docs/runbooks/OPERATIONS.md for when to run each one.
import { parseArgs } from 'node:util';
import pg from 'pg';
import { createObservability, diagnose } from '../src/server/observability.ts';
import { eraseMemberPersonalData, pilotMetrics, purgeOperationalState } from '../src/server/ops.ts';

const USAGE = `usage:
  npm run ops -- metrics --gym <slug> [--from <ISO date>] [--to <ISO date>]   (default: last 7 days)
  npm run ops -- purge
  npm run ops -- erase --user <uuid> --ref <ticket-id> --confirm`;

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const obs = createObservability({ sink: (record) => process.stderr.write(`${JSON.stringify(record)}\n`) });

async function main(): Promise<number> {
  const [command, ...rest] = process.argv.slice(2);
  const { values } = parseArgs({
    args: rest,
    options: {
      gym: { type: 'string' }, from: { type: 'string' }, to: { type: 'string' },
      user: { type: 'string' }, ref: { type: 'string' }, confirm: { type: 'boolean', default: false },
    },
    strict: true,
  });
  const url = process.env.OPS_DATABASE_URL ?? process.env.DATABASE_URL;
  if (!url) {
    console.error('OPS_DATABASE_URL (or DATABASE_URL) is not set');
    return 2;
  }
  if (command === 'erase' && (!values.user || !UUID.test(values.user) || !values.ref || !values.confirm)) {
    console.error(`erase needs --user <uuid> --ref <ticket-id> --confirm\n${USAGE}`);
    return 2;
  }
  if (command === 'metrics' && !values.gym) {
    console.error(USAGE);
    return 2;
  }
  if (!['metrics', 'purge', 'erase'].includes(command ?? '')) {
    console.error(USAGE);
    return 2;
  }

  const pool = new pg.Pool({ connectionString: url, max: 2 });
  const started = performance.now();
  try {
    let result: unknown;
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
    } else {
      result = await eraseMemberPersonalData(pool, values.user!.toLowerCase(), values.ref!);
    }
    console.log(JSON.stringify(result, null, 2));
    obs.emit('ops.job', { job: command, outcome: 'ok', duration_ms: performance.now() - started });
    return 0;
  } catch (error) {
    const d = diagnose(error);
    obs.emit('ops.job', { job: command, outcome: 'failed', duration_ms: performance.now() - started, detail: `${d.error_class} ${d.pg_code ?? ''} ${d.message}` }, 'error');
    return 1;
  } finally {
    await pool.end().catch(() => undefined);
  }
}

process.exitCode = await main();
