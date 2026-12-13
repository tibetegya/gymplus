// Static migration checks (no database): naming and ordering, and the W1
// deployment rules every migration must follow on Neon (RLS enabled and
// default privileges revoked for every new table; SECURITY DEFINER functions
// revoked from PUBLIC; no destructive statements). Used by
// tests/unit/migrations.test.ts and scripts/db-verify.ts.
import { readFileSync } from 'node:fs';
import { basename } from 'node:path';

export const MIGRATION_NAME = /^(\d{14})_[a-z0-9]+(?:_[a-z0-9]+)*\.sql$/;

function validTimestamp(ts: string): boolean {
  const [y, mo, d, h, mi, s] = [ts.slice(0, 4), ts.slice(4, 6), ts.slice(6, 8), ts.slice(8, 10), ts.slice(10, 12), ts.slice(12, 14)].map(Number);
  const date = new Date(Date.UTC(y!, mo! - 1, d!, h!, mi!, s!));
  return date.getUTCFullYear() === y && date.getUTCMonth() === mo! - 1 && date.getUTCDate() === d && h! < 24 && mi! < 60 && s! < 60;
}

/** Strips -- comments and $$-quoted bodies' comments are kept (bodies are scanned too). */
const stripComments = (sql: string): string => sql.replace(/--[^\n]*/g, '');

export interface MigrationProblem {
  file: string;
  problem: string;
}

export function checkMigrationFiles(files: readonly string[]): MigrationProblem[] {
  const problems: MigrationProblem[] = [];
  let previous = '';
  const seen = new Set<string>();
  for (const path of files) {
    const file = basename(path);
    const m = MIGRATION_NAME.exec(file);
    if (!m) {
      problems.push({ file, problem: 'name must be <14-digit UTC timestamp>_<snake_case>.sql' });
      continue;
    }
    const ts = m[1]!;
    if (!validTimestamp(ts)) problems.push({ file, problem: `timestamp ${ts} is not a valid UTC date-time` });
    if (seen.has(ts)) problems.push({ file, problem: `timestamp ${ts} is used by another migration` });
    if (ts <= previous) problems.push({ file, problem: `out of order: ${ts} does not sort after ${previous}` });
    seen.add(ts);
    previous = ts;

    const sql = stripComments(readFileSync(path, 'utf8'));
    const lower = sql.toLowerCase();

    for (const t of lower.matchAll(/create table (?:if not exists )?((?:public|private|sales)\.[a-z_][a-z0-9_]*)/g)) {
      const table = t[1]!;
      const esc = table.replace('.', '\\.');
      if (!new RegExp(`alter table ${esc}\\s+enable row level security`).test(lower)) {
        problems.push({ file, problem: `${table} is created without "enable row level security"` });
      }
      const schema = table.split('.')[0]!;
      const named = new RegExp(`revoke all on (?:table )?[^;]*\\b${esc}\\b[^;]*from[^;]*\\bpublic\\b`).test(lower);
      const schemaWide = new RegExp(`revoke all on all tables in schema ${schema}\\s+from[^;]*\\bpublic\\b`).test(lower);
      if (!named && !schemaWide) {
        problems.push({ file, problem: `${table} is created without "revoke all ... from public, anon, authenticated, service_role"` });
      }
    }

    for (const f of sql.matchAll(/create (?:or replace )?function ((?:public|private|sales)\.[a-z_][a-z0-9_]*)\s*\(([\s\S]*?)\$\$/gi)) {
      const name = f[1]!.toLowerCase();
      if (!/security definer/i.test(f[2]!)) continue;
      const esc = name.replace('.', '\\.');
      const schema = name.split('.')[0]!;
      const named = new RegExp(`revoke (?:all|execute) on function[^;]*\\b${esc}\\s*\\(`).test(lower);
      const schemaWide = new RegExp(`revoke (?:all|execute) on all functions in schema ${schema}\\s+from[^;]*\\bpublic\\b`).test(lower);
      if (!named && !schemaWide) {
        problems.push({ file, problem: `SECURITY DEFINER ${name} has no "revoke ... on function" (Postgres grants EXECUTE to PUBLIC by default)` });
      }
    }

    // Statement-level only ("before truncate on" in a trigger definition is fine).
    for (const statement of lower.split(';')) {
      const d = /^\s*(drop table|drop schema|truncate)\b/.exec(statement) ?? /^\s*alter table[^;]*\b(drop column)\b/.exec(statement);
      if (d) problems.push({ file, problem: `destructive statement "${d[1]}" (needs its own reviewed data-migration plan)` });
    }
  }
  return problems;
}

// -----------------------------------------------------------------------------
// Migration ledger (no table: each migration is recognised by an object only it
// creates). Lets scripts/neon-smoke.ts tell an empty schema, a PARTIALLY applied
// one (some migrations committed, later ones failed or never ran) and a complete
// one apart. tests/unit/migrations.test.ts requires a marker for every file.
// -----------------------------------------------------------------------------

const proc = (schema: string, name: string, bodyLike?: string): string =>
  `exists (select 1 from pg_proc p join pg_namespace n on n.oid = p.pronamespace
            where n.nspname = '${schema}' and p.proname = '${name}'${bodyLike ? ` and p.prosrc like '${bodyLike}'` : ''})`;

/** Migration name (without timestamp) -> SQL boolean that is true once it has been applied. */
export const MIGRATION_MARKERS: Readonly<Record<string, string>> = {
  platform_baseline: `to_regclass('auth.users') is not null and ${proc('auth', 'uid')}`,
  w1_foundation: proc('public', 'respond_to_gym_invitation'),
  p1_sales_leads: proc('sales', 'cache_purge_scheduled'),
  w2_onboarding: proc('private', 'guard_join_token_change'),
  w3_workouts: `to_regclass('public.workout_events') is not null`,
  w4_reception_access: proc('private', 'notify_reception_event'),
  w5_pilot_hardening: proc('private', 'erasure_status'),
  // The current body (reads the live Neon Auth row, refuses password accounts), not an earlier draft.
  neon_identity: proc('private', 'register_identity', '%neon_auth.account%'),
};

export const migrationKey = (file: string): string => basename(file).replace(/^\d{14}_/, '').replace(/\.sql$/, '');

export interface LedgerState {
  state: 'empty' | 'partial' | 'complete';
  applied: string[];
  missing: string[];
}

export async function migrationLedger(
  client: { query: <R extends object>(sql: string) => Promise<{ rows: R[] }> },
  files: readonly string[],
): Promise<LedgerState> {
  const applied: string[] = [];
  const missing: string[] = [];
  for (const file of files) {
    const key = migrationKey(file);
    const marker = MIGRATION_MARKERS[key];
    if (!marker) throw new Error(`no ledger marker for migration ${key} (scripts/lib/migrations.ts MIGRATION_MARKERS)`);
    const { rows } = await client.query<{ ok: boolean }>(`select (${marker}) as ok`);
    (rows[0]?.ok ? applied : missing).push(key);
  }
  return { state: missing.length === 0 ? 'complete' : applied.length === 0 ? 'empty' : 'partial', applied, missing };
}
