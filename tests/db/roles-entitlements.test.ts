// AC3: membership roles, entitlement states and transaction states are
// explicit, enforced and auditable.
import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import {
  ENTITLEMENT_STATUSES, GYM_ROLES, MEMBERSHIP_STATUSES, TRANSACTION_STATUSES, DEVICE_STATUSES, AUDIT_RESULTS,
  TRANSITIONS, canTransition, type TransitionKind,
} from '../../src/domain/states.ts';
import { as, DEV, GYM_A, M, rejects, rows, service, SUB, TX, U, user } from '../helpers/db.ts';

async function enumValues(name: string): Promise<string[]> {
  const r = await rows<{ v: string }>(
    service,
    `select e.enumlabel as v from pg_enum e join pg_type t on t.oid = e.enumtypid where t.typname = $1 order by e.enumsortorder`,
    [name],
  );
  return r.map((x) => x.v);
}

describe('state vocabularies are explicit and match the TypeScript contract', () => {
  test('transaction states are exactly pending, paid, failed, refunded, void', async () => {
    assert.deepEqual(await enumValues('transaction_status'), ['pending', 'paid', 'failed', 'refunded', 'void']);
    assert.deepEqual([...TRANSACTION_STATUSES], ['pending', 'paid', 'failed', 'refunded', 'void']);
  });

  test('SQL enums equal TS constants', async () => {
    assert.deepEqual(await enumValues('gym_role'), [...GYM_ROLES]);
    assert.deepEqual(await enumValues('membership_status'), [...MEMBERSHIP_STATUSES]);
    assert.deepEqual(await enumValues('entitlement_status'), [...ENTITLEMENT_STATUSES]);
    assert.deepEqual(await enumValues('device_status'), [...DEVICE_STATUSES]);
    assert.deepEqual(await enumValues('audit_result'), [...AUDIT_RESULTS]);
  });

  test('SQL transition table equals TS transition table for every state pair', async () => {
    const vocab: Record<TransitionKind, readonly string[]> = {
      membership: MEMBERSHIP_STATUSES,
      entitlement: ENTITLEMENT_STATUSES,
      transaction: TRANSACTION_STATUSES,
      device: DEVICE_STATUSES,
    };
    for (const kind of Object.keys(TRANSITIONS) as TransitionKind[]) {
      for (const from of vocab[kind]) {
        for (const to of vocab[kind]) {
          const [r] = await rows<{ ok: boolean }>(service, `select private.is_allowed_transition($1, $2, $3) as ok`, [kind, from, to]);
          assert.equal(r?.ok, canTransition(kind, from, to), `${kind}: ${from} -> ${to}`);
        }
      }
    }
  });
});

describe('membership role and status transitions', () => {
  test('owner can promote a member to admin; audit records from/to', async () => {
    await as(user(U.ownerA), async (c) => {
      await c.query(`update public.gym_memberships set role = 'admin' where id = $1`, [M.memberA]);
      const a = await c.query(
        `select action, actor_user_id, actor_role, result, metadata from public.audit_events
          where target_id = $1 and action = 'gym_membership.role_changed'`,
        [M.memberA],
      );
      assert.equal(a.rowCount, 1);
      assert.equal(a.rows[0].actor_user_id, U.ownerA);
      assert.equal(a.rows[0].actor_role, 'owner');
      assert.equal(a.rows[0].result, 'success');
      assert.deepEqual(a.rows[0].metadata.role, { from: 'member', to: 'admin' });
    });
  });

  test('admin can change staff/trainer/member roles', async () => {
    await as(user(U.adminA), async (c) => {
      const r = await c.query(`update public.gym_memberships set role = 'trainer' where id = $1 returning role`, [M.memberA]);
      assert.equal(r.rows[0]?.role, 'trainer');
    });
  });

  test('valid status transitions succeed, invalid ones are rejected for everyone', async () => {
    await as(user(U.adminA), async (c) => {
      await c.query(`update public.gym_memberships set status = 'suspended' where id = $1`, [M.memberA]);
      await c.query(`update public.gym_memberships set status = 'active' where id = $1`, [M.memberA]);
      await c.query(`update public.gym_memberships set status = 'ended', ends_on = current_date where id = $1`, [M.memberA]);
    });
    await rejects(service, `update public.gym_memberships set status = 'active' where id = $1`, [M.dualB], '23514', /invalid membership transition: ended -> active/);
    await rejects(service, `update public.gym_memberships set status = 'invited' where id = $1`, [M.memberA], '23514', /invalid membership transition/);
  });

  test('suspending a membership immediately removes tenant access', async () => {
    await as(service, async (c) => {
      await c.query(`update public.gym_memberships set status = 'suspended' where id = $1`, [M.memberA]);
      await c.query(`select set_config('request.jwt.claims', $1, true)`, [JSON.stringify({ sub: U.memberA, role: 'authenticated' })]);
      await c.query('set local role authenticated');
      const g = await c.query('select id from public.gyms');
      assert.equal(g.rowCount, 0);
    });
  });
});

describe('entitlement (subscription) transitions are server-authoritative', () => {
  test('service role walks a valid lifecycle and each step is audited', async () => {
    await as(service, async (c) => {
      for (const s of ['grace', 'expired', 'active', 'suspended', 'active', 'cancelled']) {
        await c.query(`update public.subscriptions set status = $2 where id = $1`, [SUB.memberA, s]);
      }
      const a = await c.query(
        `select metadata->'status' as s, actor_type from public.audit_events
          where target_id = $1 and action = 'subscription.status_changed' order by occurred_at, id`,
        [SUB.memberA],
      );
      assert.equal(a.rowCount, 6);
      assert.ok(a.rows.every((r) => r.actor_type === 'service'));
    });
  });

  test('cancelled is terminal and pending cannot jump to expired', async () => {
    await rejects(service, `update public.subscriptions set status = 'active' where id = $1`, [SUB.dualB], '23514', /cancelled -> active/);
    await as(service, async (c) => {
      const r = await c.query(
        `insert into public.subscriptions (gym_id, membership_id, plan_code) values ($1, $2, 'monthly') returning id`,
        [GYM_A, M.staffA],
      );
      await assert.rejects(c.query(`update public.subscriptions set status = 'expired' where id = $1`, [r.rows[0].id]), /pending -> expired/);
    });
  });

  test('an active entitlement needs a date window; one live entitlement per membership', async () => {
    await rejects(
      service,
      `insert into public.subscriptions (gym_id, membership_id, plan_code, status) values ($1, $2, 'monthly', 'active')`,
      [GYM_A, M.staffA],
      '23514',
    );
    await rejects(
      service,
      `insert into public.subscriptions (gym_id, membership_id, plan_code, status, starts_on, expires_on)
       values ($1, $2, 'monthly', 'active', current_date, current_date + 30)`,
      [GYM_A, M.memberA],
      '23505',
    );
  });

  test('has_active_entitlement reflects status, window and membership state', async () => {
    const check = async (membership: string) =>
      (await rows<{ ok: boolean }>(service, `select private.has_active_entitlement($1) as ok`, [membership]))[0]?.ok;
    assert.equal(await check(M.memberA), true);
    assert.equal(await check(M.expiredA), false);
    assert.equal(await check(M.dualB), false);
    assert.equal(await check(M.staffA), false);
  });
});

describe('transaction state machine', () => {
  test('pending -> paid -> refunded is allowed and stamps status_changed_at', async () => {
    await as(service, async (c) => {
      const before = (await c.query(`select status_changed_at from public.transactions where id = $1`, [TX.pendingA])).rows[0];
      await c.query(`select pg_sleep(0.01)`);
      await c.query(`update public.transactions set status = 'paid' where id = $1`, [TX.pendingA]);
      const r = await c.query(`update public.transactions set status = 'refunded' where id = $1 returning status, status_changed_at`, [TX.pendingA]);
      assert.equal(r.rows[0].status, 'refunded');
      assert.ok(r.rows[0].status_changed_at > before.status_changed_at);
    });
  });

  for (const [id, to, label] of [
    [TX.paidA, 'pending', 'paid -> pending'],
    [TX.paidA, 'void', 'paid -> void'],
    [TX.refundedB, 'paid', 'refunded -> paid'],
  ] as const) {
    test(`${label} is rejected`, async () => {
      await rejects(service, `update public.transactions set status = $2 where id = $1`, [id, to], '23514', /invalid transaction transition/);
    });
  }

  test('failed and void are terminal', async () => {
    await as(service, async (c) => {
      await c.query(`update public.transactions set status = 'failed' where id = $1`, [TX.pendingA]);
      await assert.rejects(c.query(`update public.transactions set status = 'paid' where id = $1`, [TX.pendingA]), /failed -> paid/);
    });
    await as(service, async (c) => {
      await c.query(`update public.transactions set status = 'void' where id = $1`, [TX.pendingA]);
      await assert.rejects(c.query(`update public.transactions set status = 'pending' where id = $1`, [TX.pendingA]), /void -> pending/);
    });
  });

  test('provider references are unique per provider', async () => {
    await rejects(
      service,
      `insert into public.transactions (gym_id, membership_id, amount_ugx, payment_method, status, provider, provider_ref)
       values ($1, $2, 1000, 'mtn_momo', 'pending', 'fixture_provider', 'FIXTURE-A-0001')`,
      [GYM_A, M.memberA],
      '23505',
    );
  });
});

describe('device trust transitions', () => {
  test('pending -> trusted -> revoked stamps timestamps; revoked is terminal', async () => {
    await as(service, async (c) => {
      const r = await c.query(
        `insert into public.device_registrations (gym_id, membership_id, device_key_hash) values ($1, $2, 'lifecycleDeviceHash00001') returning id`,
        [GYM_A, M.memberA],
      );
      const id = r.rows[0].id;
      const t = await c.query(`update public.device_registrations set status = 'trusted' where id = $1 returning trusted_at`, [id]);
      assert.ok(t.rows[0].trusted_at);
      const v = await c.query(`update public.device_registrations set status = 'revoked' where id = $1 returning revoked_at`, [id]);
      assert.ok(v.rows[0].revoked_at);
      await assert.rejects(c.query(`update public.device_registrations set status = 'trusted' where id = $1`, [id]), /revoked -> trusted/);
    });
    await rejects(service, `update public.device_registrations set status = 'pending' where id = $1`, [DEV.memberA], '23514');
  });
});
