import assert from 'node:assert/strict';
import { after } from 'node:test';
import pg from 'pg';
import type { ClientBase } from 'pg';
import { withCaller, type Caller } from '../../src/server/db-context.ts';

const url = process.env.TEST_DATABASE_URL;
if (!url) {
  throw new Error('TEST_DATABASE_URL is not set. Run `npm test`, which provisions the database.');
}

export const pool = new pg.Pool({ connectionString: url, max: 4 });
after(async () => {
  await pool.end();
});

export const GYM_A = 'aaaaaaaa-0000-4000-8000-000000000001';
export const GYM_B = 'bbbbbbbb-0000-4000-8000-000000000001';

export const U = {
  ownerA: 'a0000000-0000-4000-8000-000000000001',
  adminA: 'a0000000-0000-4000-8000-000000000002',
  staffA: 'a0000000-0000-4000-8000-000000000003',
  memberA: 'a0000000-0000-4000-8000-000000000004',
  expiredA: 'a0000000-0000-4000-8000-000000000005',
  ownerB: 'b0000000-0000-4000-8000-000000000001',
  adminB: 'b0000000-0000-4000-8000-000000000002',
  memberB: 'b0000000-0000-4000-8000-000000000004',
  dual: 'd0000000-0000-4000-8000-000000000001',
  multi: 'c0000000-0000-4000-8000-000000000001',
  outsider: 'e0000000-0000-4000-8000-000000000001',
} as const;

export const M = {
  ownerA: 'a1000000-0000-4000-8000-000000000001',
  adminA: 'a1000000-0000-4000-8000-000000000002',
  staffA: 'a1000000-0000-4000-8000-000000000003',
  memberA: 'a1000000-0000-4000-8000-000000000004',
  expiredA: 'a1000000-0000-4000-8000-000000000005',
  dualA: 'a1000000-0000-4000-8000-000000000006',
  ownerB: 'b1000000-0000-4000-8000-000000000001',
  adminB: 'b1000000-0000-4000-8000-000000000002',
  memberB: 'b1000000-0000-4000-8000-000000000004',
  dualB: 'b1000000-0000-4000-8000-000000000006',
  multiA: 'a1000000-0000-4000-8000-000000000007',
  multiB: 'b1000000-0000-4000-8000-000000000007',
} as const;

export const SUB = {
  memberA: 'a2000000-0000-4000-8000-000000000004',
  expiredA: 'a2000000-0000-4000-8000-000000000005',
  memberB: 'b2000000-0000-4000-8000-000000000004',
  dualB: 'b2000000-0000-4000-8000-000000000006',
} as const;

export const TX = {
  paidA: 'a3000000-0000-4000-8000-000000000001',
  pendingA: 'a3000000-0000-4000-8000-000000000002',
  paidB: 'b3000000-0000-4000-8000-000000000001',
  refundedB: 'b3000000-0000-4000-8000-000000000002',
} as const;

export const DEV = {
  memberA: 'a4000000-0000-4000-8000-000000000004',
  memberB: 'b4000000-0000-4000-8000-000000000004',
} as const;

/** Tenant-bearing tables (carry gym_id). gyms itself is keyed by id. */
export const TENANT_TABLES = ['gym_memberships', 'subscriptions', 'transactions', 'device_registrations', 'audit_events'] as const;

export const user = (userId: string): Caller => ({ kind: 'user', userId });
export const anon: Caller = { kind: 'anon' };
export const service: Caller = { kind: 'service' };

/** Run as `caller` inside a transaction that is always rolled back. */
export async function as<T>(caller: Caller, fn: (c: ClientBase) => Promise<T>): Promise<T> {
  const client = await pool.connect();
  try {
    return await withCaller(client, caller, fn, { rollback: true });
  } finally {
    client.release();
  }
}

/** Switch identity mid-transaction (e.g. seed a row as service, then probe as a user). */
export async function switchTo(c: ClientBase, caller: Caller): Promise<void> {
  const role = caller.kind === 'user' ? 'authenticated' : caller.kind === 'anon' ? 'anon' : 'service_role';
  const claims = caller.kind === 'user' ? { sub: caller.userId, role } : { role };
  await c.query(`set local role ${role}`);
  await c.query(`select set_config('request.jwt.claims', $1, true)`, [JSON.stringify(claims)]);
}

export async function rows<T extends Record<string, unknown> = Record<string, unknown>>(
  caller: Caller,
  sql: string,
  params: unknown[] = [],
): Promise<T[]> {
  return as(caller, async (c) => (await c.query<T>(sql, params)).rows);
}

/** Asserts the statement fails with the given SQLSTATE and message pattern. */
export async function rejects(caller: Caller, sql: string, params: unknown[], code: string, message?: RegExp): Promise<void> {
  await assert.rejects(
    as(caller, (c) => c.query(sql, params)),
    (error: { code?: string; message: string }) => {
      assert.equal(error.code, code, `expected SQLSTATE ${code}, got ${error.code}: ${error.message}`);
      if (message) assert.match(error.message, message);
      return true;
    },
  );
}

export const RLS_VIOLATION = /new row violates row-level security policy/;
export const PERMISSION_DENIED = /permission denied/;
