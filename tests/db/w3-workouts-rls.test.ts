// W3 database contract for workout_events: tenant isolation under RLS, no
// client write path, append-only ledger, at-most-once per member, and the
// composite FK that prevents pairing one gym with another gym's member.
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { describe, test } from 'node:test';
import type { ClientBase } from 'pg';
import { as, GYM_A, GYM_B, M, PERMISSION_DENIED, pool, rejects, rows, service, switchTo, U, user } from '../helpers/db.ts';

const KEY = () => `wk1_${randomUUID().replace(/-/g, '').padEnd(43, 'A').slice(0, 43)}`;

async function seed(c: ClientBase, gymId: string, membershipId: string, seq: number, eventId = randomUUID()): Promise<string> {
  await c.query(
    `insert into public.workout_events (gym_id, membership_id, event_id, idempotency_key, event_type, session_id, occurred_at, client_seq, data, member_seq)
     values ($1, $2, $3, $4, 'set_logged', $5, now(), $6, '{"exercise_ref":"opengym:squat","reps":5,"weight_kg":80}', $6)`,
    [gymId, membershipId, eventId, KEY(), randomUUID(), seq],
  );
  return eventId;
}

/** Seeds one event for member A (gym A), member B (gym B) and multi (member in A), then reads as `reader`. */
async function visibleTo(reader: string): Promise<string[]> {
  return as(service, async (c) => {
    await seed(c, GYM_A, M.memberA, 1);
    await seed(c, GYM_B, M.memberB, 1);
    await seed(c, GYM_A, M.multiA, 1);
    await switchTo(c, user(reader));
    return (await c.query<{ membership_id: string }>('select membership_id from public.workout_events order by membership_id')).rows.map((r) => r.membership_id);
  });
}

describe('workout_events read isolation (RLS)', () => {
  test('a member sees only their own events', async () => {
    assert.deepEqual(await visibleTo(U.memberA), [M.memberA]);
    assert.deepEqual(await visibleTo(U.memberB), [M.memberB]);
  });

  test('owner/admin read their own gym only; front-desk staff and outsiders read nothing', async () => {
    assert.deepEqual(await visibleTo(U.ownerA), [M.memberA, M.multiA].sort());
    assert.deepEqual(await visibleTo(U.adminB), [M.memberB]);
    assert.deepEqual(await visibleTo(U.staffA), []);
    assert.deepEqual(await visibleTo(U.outsider), []);
  });

  test('a trainer in gym B (member in gym A) reads gym B logs and only their own log in gym A', async () => {
    assert.deepEqual(await visibleTo(U.multi), [M.multiA, M.memberB].sort());
  });

  test('own rows of an ended membership are not readable (active-membership-only), but stay stored', async () => {
    const seen = await as(service, async (c) => {
      await seed(c, GYM_B, M.dualB, 1); // dual's gym-B membership has ended
      await seed(c, GYM_A, M.dualA, 1); // dual's gym-A membership is active
      await switchTo(c, user(U.dual));
      return (await c.query<{ membership_id: string }>('select membership_id from public.workout_events')).rows.map((r) => r.membership_id);
    });
    assert.deepEqual(seen, [M.dualA]);
  });

  test('anon cannot read workout events', async () => {
    await rejects({ kind: 'anon' }, 'select * from public.workout_events', [], '42501', PERMISSION_DENIED);
  });
});

describe('no client write path; append-only for everyone', () => {
  test('authenticated users cannot insert, update or delete (only the server ingests)', async () => {
    const insert = `insert into public.workout_events (gym_id, membership_id, event_id, idempotency_key, event_type, session_id, occurred_at, client_seq, data, member_seq)
                    values ($1, $2, gen_random_uuid(), $3, 'set_logged', gen_random_uuid(), now(), 1, '{}', 1)`;
    await rejects(user(U.memberA), insert, [GYM_A, M.memberA, KEY()], '42501', PERMISSION_DENIED);
    await rejects(user(U.ownerA), 'update public.workout_events set data = $1', ['{}'], '42501', PERMISSION_DENIED);
    await rejects(user(U.ownerA), 'delete from public.workout_events', [], '42501', PERMISSION_DENIED);
  });

  test('the service role has no UPDATE/DELETE, and the append-only trigger stops even the table owner', async () => {
    for (const sql of ['update public.workout_events set data = \'{"reps":1}\'', 'delete from public.workout_events']) {
      await rejects(service, sql, [], '42501', PERMISSION_DENIED);
      const owner = await pool.connect();
      try {
        await owner.query('begin'); // table owner (migration role), rolled back below
        await seed(owner, GYM_A, M.memberA, 1);
        await assert.rejects(owner.query(sql), (e: { code?: string; message: string }) => e.code === '42501' && /append-only/.test(e.message));
      } finally {
        await owner.query('rollback').catch(() => undefined);
        owner.release();
      }
    }
  });

  test('service_role holds only SELECT/INSERT; authenticated only SELECT; anon nothing', async () => {
    const privs = await rows<{ role: string; priv: string; granted: boolean }>(
      service,
      `select r.role, p.priv, has_table_privilege(r.role, 'public.workout_events', p.priv) as granted
         from unnest(array['anon', 'authenticated', 'service_role']) as r(role)
        cross join unnest(array['SELECT', 'INSERT', 'UPDATE', 'DELETE', 'TRUNCATE', 'REFERENCES', 'TRIGGER']) as p(priv)
        order by 1, 2`,
    );
    assert.deepEqual(
      privs.filter((p) => p.granted).map((p) => `${p.role}:${p.priv}`),
      ['authenticated:SELECT', 'service_role:INSERT', 'service_role:SELECT'],
    );
  });
});

describe('integrity constraints', () => {
  test('an event cannot pair gym B with a gym A membership (composite FK)', async () => {
    await assert.rejects(
      as(service, (c) => seed(c, GYM_B, M.memberA, 1)),
      (e: { code?: string }) => e.code === '23503',
    );
  });

  test('the same event id is stored at most once per member, but never collides across members', async () => {
    const eventId = randomUUID();
    await assert.rejects(
      as(service, async (c) => {
        await seed(c, GYM_A, M.memberA, 1, eventId);
        await seed(c, GYM_A, M.memberA, 2, eventId);
      }),
      (e: { code?: string; constraint?: string }) => e.code === '23505' && e.constraint === 'workout_events_event_once',
    );
    // Another tenant re-using the id gets its own row: no cross-tenant dedupe, no information leak.
    await as(service, async (c) => {
      await seed(c, GYM_A, M.memberA, 1, eventId);
      await seed(c, GYM_B, M.memberB, 1, eventId);
    });
  });

  test('member_seq is unique per member (gap-free pull cursor)', async () => {
    await assert.rejects(
      as(service, async (c) => {
        await seed(c, GYM_A, M.memberA, 1);
        await seed(c, GYM_A, M.memberA, 1);
      }),
      (e: { constraint?: string }) => e.constraint === 'workout_events_member_seq',
    );
  });

  test('idempotency keys must have the wk1 shape', async () => {
    await assert.rejects(
      as(service, (c) =>
        c.query(
          `insert into public.workout_events (gym_id, membership_id, event_id, idempotency_key, event_type, session_id, occurred_at, client_seq, data, member_seq)
           values ($1, $2, gen_random_uuid(), 'retry-1', 'set_logged', gen_random_uuid(), now(), 1, '{}', 1)`,
          [GYM_A, M.memberA],
        ),
      ),
      (e: { code?: string }) => e.code === '23514',
    );
  });
});
