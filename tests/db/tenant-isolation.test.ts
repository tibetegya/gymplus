// AC1: two fixture gyms coexist; member/admin requests cannot read or mutate
// the other gym's tenant-bearing rows.
import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import {
  as, DEV, GYM_A, GYM_B, M, rejects, rows, RLS_VIOLATION, service, SUB, TENANT_TABLES, TX, U, user,
} from '../helpers/db.ts';

describe('two-gym fixture', () => {
  test('both gyms and their tenant rows coexist (service view)', async () => {
    const gyms = await rows<{ id: string }>(service, 'select id from public.gyms order by slug');
    assert.deepEqual(gyms.map((g) => g.id), [GYM_A, GYM_B]);
    for (const table of TENANT_TABLES) {
      const counts = await rows<{ gym_id: string; n: string }>(
        service,
        `select gym_id, count(*) as n from public.${table} group by gym_id`,
      );
      const byGym = new Set(counts.map((c) => c.gym_id));
      assert.ok(byGym.has(GYM_A) && byGym.has(GYM_B), `${table} should have rows in both gyms`);
    }
  });
});

const readers = [
  { name: 'gym A owner', id: U.ownerA, own: GYM_A, other: GYM_B },
  { name: 'gym A admin', id: U.adminA, own: GYM_A, other: GYM_B },
  { name: 'gym A staff', id: U.staffA, own: GYM_A, other: GYM_B },
  { name: 'gym A member', id: U.memberA, own: GYM_A, other: GYM_B },
  { name: 'gym B admin', id: U.adminB, own: GYM_B, other: GYM_A },
  { name: 'gym B member', id: U.memberB, own: GYM_B, other: GYM_A },
];

describe('cross-tenant reads are invisible', () => {
  for (const r of readers) {
    test(`${r.name} sees no rows of the other gym in any tenant table`, async () => {
      const gyms = await rows<{ id: string }>(user(r.id), 'select id from public.gyms');
      assert.deepEqual(gyms.map((g) => g.id), [r.own]);
      for (const table of TENANT_TABLES) {
        const leaked = await rows(user(r.id), `select id from public.${table} where gym_id <> $1`, [r.own]);
        assert.equal(leaked.length, 0, `${r.name} leaked ${table} rows`);
        // An explicit client-supplied gym_id filter does not widen scope.
        const filtered = await rows(user(r.id), `select id from public.${table} where gym_id = $1`, [r.other]);
        assert.equal(filtered.length, 0, `${r.name} read ${table} via gym_id filter`);
      }
    });
  }

  test('gym A admin cannot fetch a gym B row by primary key', async () => {
    for (const [table, id] of [
      ['gym_memberships', M.memberB],
      ['subscriptions', SUB.memberB],
      ['transactions', TX.paidB],
      ['device_registrations', DEV.memberB],
    ] as const) {
      const found = await rows(user(U.adminA), `select 1 from public.${table} where id = $1`, [id]);
      assert.equal(found.length, 0, table);
    }
  });

  test('profiles are visible only within a shared gym', async () => {
    const seen = await rows<{ id: string }>(user(U.staffA), 'select id from public.profiles');
    const ids = new Set(seen.map((p) => p.id));
    assert.ok(ids.has(U.memberA));
    assert.ok(!ids.has(U.memberB), 'gym A staff must not see gym B member profile');
    assert.ok(!ids.has(U.adminB));
    const mine = await rows<{ id: string }>(user(U.memberB), 'select id from public.profiles');
    assert.deepEqual(mine.map((p) => p.id), [U.memberB]);
  });

  test('an ended membership grants no access to that gym', async () => {
    const gyms = await rows<{ id: string }>(user(U.dual), 'select id from public.gyms');
    assert.deepEqual(gyms.map((g) => g.id), [GYM_A]);
    // Still sees own historical rows in B (read-only history), nothing else of B.
    const bRows = await rows<{ id: string }>(user(U.dual), 'select id from public.gym_memberships where gym_id = $1', [GYM_B]);
    assert.deepEqual(bRows.map((r) => r.id), [M.dualB]);
    const bSubs = await rows<{ id: string }>(user(U.dual), 'select id from public.subscriptions where gym_id = $1', [GYM_B]);
    assert.deepEqual(bSubs.map((r) => r.id), [SUB.dualB]);
  });
});

describe('cross-tenant writes are blocked', () => {
  test('UPDATE of another gym’s rows affects nothing (USING filters them out)', async () => {
    await as(user(U.adminA), async (c) => {
      const m = await c.query(`update public.gym_memberships set status = 'suspended' where id = $1`, [M.memberB]);
      assert.equal(m.rowCount, 0);
      const g = await c.query(`update public.gyms set name = 'pwned' where id = $1`, [GYM_B]);
      assert.equal(g.rowCount, 0);
      const p = await c.query(`update public.profiles set full_name = 'pwned' where id = $1`, [U.memberB]);
      assert.equal(p.rowCount, 0);
    });
    await as(user(U.ownerB), async (c) => {
      const m = await c.query(`update public.gym_memberships set role = 'trainer' where gym_id = $1`, [GYM_A]);
      assert.equal(m.rowCount, 0);
    });
    const [after] = await rows<{ status: string }>(service, 'select status from public.gym_memberships where id = $1', [M.memberB]);
    assert.equal(after?.status, 'active');
  });

  test('admin cannot create a membership in another gym (or their own)', async () => {
    for (const gym of [GYM_B, GYM_A]) {
      await rejects(
        user(U.adminA),
        `insert into public.gym_memberships (gym_id, user_id, role, status) values ($1, $2, 'member', 'invited')`,
        [gym, U.memberB],
        '42501',
        /permission denied/,
      );
    }
  });

  test('staff cannot record a transaction for another gym (WITH CHECK)', async () => {
    await rejects(
      user(U.staffA),
      `insert into public.transactions (gym_id, membership_id, amount_ugx, payment_method, recorded_by)
       values ($1, $2, 50000, 'cash', $3)`,
      [GYM_B, M.memberB, U.staffA],
      '42501',
      RLS_VIOLATION,
    );
  });

  test('a client-supplied gym_id cannot pair own gym with another gym’s membership', async () => {
    // Passes the policy (own gym) but the composite FK rejects the mismatched membership.
    await rejects(
      user(U.staffA),
      `insert into public.transactions (gym_id, membership_id, amount_ugx, payment_method, recorded_by)
       values ($1, $2, 50000, 'cash', $3)`,
      [GYM_A, M.memberB, U.staffA],
      '23503',
    );
  });

  test('member cannot register a device on another gym’s membership', async () => {
    await rejects(
      user(U.memberA),
      `insert into public.device_registrations (gym_id, membership_id, device_key_hash) values ($1, $2, 'attackerDeviceHash000001')`,
      [GYM_B, M.memberB],
      '42501',
      RLS_VIOLATION,
    );
  });

  test('ended member cannot write into the gym they left', async () => {
    await rejects(
      user(U.dual),
      `insert into public.device_registrations (gym_id, membership_id, device_key_hash) values ($1, $2, 'dualDeviceHash0000000001')`,
      [GYM_B, M.dualB],
      '42501',
      RLS_VIOLATION,
    );
  });

  test('rows cannot be moved between tenants, even by the service role', async () => {
    await rejects(service, `update public.subscriptions set gym_id = $1 where id = $2`, [GYM_B, SUB.memberA], '23514', /gym_id is immutable/);
    await rejects(service, `update public.gym_memberships set user_id = $1 where id = $2`, [U.outsider, M.memberA], '23514', /user_id is immutable/);
  });
});

describe('a person in two gyms', () => {
  test('per-gym role applies only in that gym (trainer in B grants nothing extra in A)', async () => {
    const ms = await rows<{ gym_id: string }>(user(U.multi), 'select gym_id from public.gym_memberships order by gym_id');
    assert.deepEqual(ms.map((m) => m.gym_id), [GYM_A, GYM_B], 'sees only own memberships in each gym');
    const tx = await rows(user(U.multi), 'select 1 from public.transactions');
    assert.equal(tx.length, 0, 'trainer/member roles do not expose gym-wide transactions');
  });
});
