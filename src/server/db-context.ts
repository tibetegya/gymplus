// Runs SQL as the request's database role (anon / authenticated / service_role,
// created by db/migrations/20261210000000_platform_baseline.sql) with its
// claims in `request.jwt.claims`, so Postgres RLS (not application code) is the
// enforcement point. Everything is transaction-local, so this also holds on
// Neon's pooled (PgBouncer transaction-mode) endpoint.
import type { ClientBase } from 'pg';

export type Caller =
  | { kind: 'user'; userId: string }
  | { kind: 'anon' }
  | { kind: 'service' };

const ROLE_FOR: Record<Caller['kind'], string> = {
  user: 'authenticated',
  anon: 'anon',
  service: 'service_role',
};

/**
 * Executes `fn` inside a transaction with the caller's database role and JWT
 * claims. Only `sub` and `role` are set: tenant scope is never taken from
 * claims or request parameters, it is derived from gym_memberships by RLS.
 * Pass `rollback: true` for read-only probes and tests.
 */
export async function withCaller<T>(
  client: ClientBase,
  caller: Caller,
  fn: (client: ClientBase) => Promise<T>,
  options: { rollback?: boolean } = {},
): Promise<T> {
  const role = ROLE_FOR[caller.kind];
  const claims = caller.kind === 'user' ? { sub: caller.userId, role } : { role };
  await client.query('begin');
  try {
    await client.query(`set local role ${role}`);
    await client.query(`select set_config('request.jwt.claims', $1, true)`, [JSON.stringify(claims)]);
    const result = await fn(client);
    await client.query(options.rollback ? 'rollback' : 'commit');
    return result;
  } catch (error) {
    await client.query('rollback');
    throw error;
  }
}
