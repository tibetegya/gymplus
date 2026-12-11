// Shared database bootstrap for scripts/run-tests.ts and scripts/db-verify.ts:
// a disposable postgres:16-alpine container (or $DATABASE_URL), the ordered
// list of SQL files, and a fail-fast applier that names the failing file.
import { execFileSync } from 'node:child_process';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import pg from 'pg';

export const root = new URL('../..', import.meta.url).pathname;

export const POSTGRES_IMAGE = 'postgres:16-alpine';

export interface Server {
  /** Superuser URL of the maintenance database. */
  url: string;
  /** Container id when we started one (docker exec target for pg_dump/pg_restore). */
  containerId: string | null;
  stop: () => void;
}

export function startContainer(): Server {
  const id = execFileSync(
    'docker',
    ['run', '-d', '--rm', '-e', 'POSTGRES_PASSWORD=postgres', '-p', '127.0.0.1::5432', POSTGRES_IMAGE],
    { encoding: 'utf8' },
  ).trim();
  const port = execFileSync('docker', ['port', id, '5432/tcp'], { encoding: 'utf8' }).trim().split(':').pop();
  return {
    url: `postgres://postgres:postgres@127.0.0.1:${port}/postgres`,
    containerId: id,
    stop: () => {
      execFileSync('docker', ['stop', id], { stdio: 'ignore' });
    },
  };
}

/** $DATABASE_URL when set (CI service container, local Postgres), else a disposable container. */
export function openServer(): Server {
  const url = process.env.DATABASE_URL;
  return url ? { url, containerId: null, stop: () => undefined } : startContainer();
}

export async function waitForServer(url: string): Promise<void> {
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

export function withDatabase(url: string, database: string): string {
  const parsed = new URL(url);
  parsed.pathname = `/${database}`;
  return parsed.toString();
}

export const maskUrl = (url: string): string => url.replace(/:[^:@/]+@/, ':***@');

const sqlIn = (dir: string): string[] =>
  readdirSync(join(root, dir))
    .filter((name) => name.endsWith('.sql'))
    .sort()
    .map((name) => join(root, dir, name));

export const SHIM_FILE = join(root, 'supabase/tests/supabase_shim.sql');
export const migrationFiles = (): string[] => sqlIn('supabase/migrations');
export const seedFiles = (): string[] => sqlIn('supabase/seed');
export const REHEARSAL_SEED = join(root, 'supabase/pilot/rehearsal_seed.sql');

/** The automated-test schema: shim, every migration, every fixture seed, in filename order. */
export const testSchemaFiles = (): string[] => [SHIM_FILE, ...migrationFiles(), ...seedFiles()];

export async function recreateDatabase(adminUrl: string, database: string): Promise<string> {
  const admin = new pg.Client({ connectionString: adminUrl });
  await admin.connect();
  try {
    await admin.query(`drop database if exists ${database} with (force)`);
    await admin.query(`create database ${database}`);
  } finally {
    await admin.end();
  }
  return withDatabase(adminUrl, database);
}

export async function dropDatabase(adminUrl: string, database: string): Promise<void> {
  const admin = new pg.Client({ connectionString: adminUrl });
  await admin.connect();
  try {
    await admin.query(`drop database if exists ${database} with (force)`);
  } finally {
    await admin.end();
  }
}

/** Applies `files` in order on one connection; throws naming the first file that fails. */
export async function applyFiles(url: string, files: readonly string[], log: (line: string) => void = console.log): Promise<void> {
  const client = new pg.Client({ connectionString: url });
  await client.connect();
  try {
    for (const file of files) {
      try {
        await client.query(readFileSync(file, 'utf8'));
      } catch (error) {
        throw new Error(`Failed applying ${file.slice(root.length)}: ${(error as Error).message}`, { cause: error });
      }
      log(`applied ${file.slice(root.length)}`);
    }
  } finally {
    await client.end();
  }
}
