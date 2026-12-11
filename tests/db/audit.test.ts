// AC4: audit records identify actor, tenant, action, result and timestamp,
// are append-only, and never carry secrets.
import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import { recordAuditEvent } from '../../src/server/audit.ts';
import { as, GYM_A, GYM_B, M, pool, rejects, rows, service, U, user } from '../helpers/db.ts';

const FAKE_JWT = 'eyJhbGciOiJIUzI1NiJ9.eyJyb2xlIjoic2VydmljZV9yb2xlIn0.c2lnbmF0dXJlLWZha2U';
const FAKE_SERVICE_KEY = 'fixture-service-role-key-not-real-0001';

describe('audit record shape', () => {
  test('a client action is attributed to actor, tenant, action, result, timestamp', async () => {
    await as(user(U.adminA), async (c) => {
      await c.query(`update public.gym_memberships set status = 'suspended' where id = $1`, [M.memberA]);
      const { rows: [e] } = await c.query(
        `select * from public.audit_events where target_id = $1 order by occurred_at desc limit 1`,
        [M.memberA],
      );
      assert.equal(e.gym_id, GYM_A);
      assert.equal(e.actor_type, 'user');
      assert.equal(e.actor_user_id, U.adminA);
      assert.equal(e.actor_role, 'admin');
      assert.equal(e.action, 'gym_membership.status_changed');
      assert.equal(e.target_table, 'gym_memberships');
      assert.equal(e.result, 'success');
      assert.ok(e.occurred_at instanceof Date);
      assert.deepEqual(e.metadata.status, { from: 'active', to: 'suspended' });
      assert.deepEqual(e.metadata.changed, ['status']);
    });
  });

  test('inserts are audited with safe summary fields only', async () => {
    await as(user(U.staffA), async (c) => {
      const t = await c.query(
        `insert into public.transactions (gym_id, membership_id, amount_ugx, payment_method, recorded_by)
         values ($1, $2, 75000, 'cash', $3) returning id`,
        [GYM_A, M.memberA, U.staffA],
      );
      await c.query(`set local role service_role`);
      const { rows: [e] } = await c.query(`select * from public.audit_events where target_id = $1`, [t.rows[0].id]);
      assert.equal(e.action, 'transaction.created');
      assert.equal(e.actor_user_id, U.staffA);
      assert.equal(e.actor_role, 'staff');
      assert.deepEqual(e.metadata, { status: 'pending', amount_ugx: 75000, payment_method: 'cash' });
    });
  });

  test('server-side writes are attributed to the service actor; seed to system', async () => {
    await as(service, async (c) => {
      await c.query(`update public.subscriptions set status = 'grace' where membership_id = $1`, [M.memberA]);
      const { rows: [e] } = await c.query(
        `select actor_type, actor_user_id, actor_role from public.audit_events where action = 'subscription.status_changed' and gym_id = $1`,
        [GYM_A],
      );
      assert.deepEqual(e, { actor_type: 'service', actor_user_id: null, actor_role: 'service_role' });
      const seeded = await c.query(`select distinct actor_type from public.audit_events where action like '%.created'`);
      assert.deepEqual(seeded.rows.map((r) => r.actor_type), ['system']);
    });
  });

  test('profile changes are not audited with PII values', async () => {
    await as(user(U.memberA), async (c) => {
      await c.query(`update public.profiles set phone_e164 = '+256700009999' where id = $1`, [U.memberA]);
      await c.query(`set local role service_role`);
      const all = await c.query(`select metadata::text as m, coalesce(reason, '') as r from public.audit_events`);
      assert.ok(all.rows.every((r) => !r.m.includes('+256700009999') && !r.r.includes('+256700009999')));
    });
  });

  test('owners/admins read only their own gym’s audit trail', async () => {
    const a = await rows<{ gym_id: string }>(user(U.ownerA), 'select distinct gym_id from public.audit_events');
    assert.deepEqual(a.map((r) => r.gym_id), [GYM_A]);
    const b = await rows<{ gym_id: string }>(user(U.adminB), 'select distinct gym_id from public.audit_events');
    assert.deepEqual(b.map((r) => r.gym_id), [GYM_B]);
  });
});

describe('denied decisions are auditable through the server path', () => {
  test('recordAuditEvent writes a denied row with actor and tenant', async () => {
    await as(service, async (c) => {
      const id = await recordAuditEvent(c, {
        gymId: GYM_B,
        actorUserId: U.adminA,
        action: 'tenant.access_denied',
        result: 'denied',
        reason: 'not_a_member_of_requested_gym',
        metadata: { requested_gym_id: GYM_B, path: '/api/v1/members' },
      });
      const { rows: [e] } = await c.query(`select * from public.audit_events where id = $1`, [id]);
      assert.equal(e.result, 'denied');
      assert.equal(e.actor_type, 'user');
      assert.equal(e.actor_user_id, U.adminA);
      assert.equal(e.actor_role, 'non_member', 'actor has no live role in gym B; never attributed the server credential');
      assert.equal(e.gym_id, GYM_B);
    });
  });

  test('clients cannot call the audit RPC', async () => {
    await rejects(
      user(U.ownerA),
      `select public.record_audit_event($1, 'fake.event', 'success')`,
      [GYM_A],
      '42501',
      /permission denied/,
    );
  });
});

describe('actor_role accuracy', () => {
  test('ended members and outsiders are recorded as non_member; live members by their gym role', async () => {
    await as(service, async (c) => {
      const record = async (gymId: string, actor: string) => {
        const id = await recordAuditEvent(c, { gymId, actorUserId: actor, action: 'tenant.access_denied', result: 'denied' });
        return (await c.query(`select actor_type, actor_role from public.audit_events where id = $1`, [id])).rows[0];
      };
      assert.deepEqual(await record(GYM_B, U.dual), { actor_type: 'user', actor_role: 'non_member' });
      assert.deepEqual(await record(GYM_A, U.outsider), { actor_type: 'user', actor_role: 'non_member' });
      assert.deepEqual(await record(GYM_A, U.staffA), { actor_type: 'user', actor_role: 'staff' });
    });
  });
});

describe('append-only', () => {
  test('audit rows cannot be updated, deleted or truncated, even by the service role', async () => {
    // service_role has no UPDATE/DELETE/TRUNCATE grant at all...
    await rejects(service, `update public.audit_events set result = 'success'`, [], '42501', /permission denied/);
    await rejects(service, `delete from public.audit_events`, [], '42501', /permission denied/);
    await rejects(service, `truncate public.audit_events`, [], '42501', /permission denied/);
  });

  test('the table owner (migrations/superuser) is stopped by the append-only triggers', async () => {
    for (const sql of [
      `update public.audit_events set result = 'success'`,
      `delete from public.audit_events`,
      `truncate public.audit_events`,
    ]) {
      const client = await pool.connect();
      try {
        await client.query('begin');
        await assert.rejects(client.query(sql), /append-only/);
      } finally {
        await client.query('rollback');
        client.release();
      }
    }
  });

  test('occurred_at is server-assigned', async () => {
    await as(service, async (c) => {
      const r = await c.query(
        `insert into public.audit_events (gym_id, actor_type, action, result, occurred_at)
         values ($1, 'service', 'test.backdated', 'success', '2000-01-01') returning occurred_at`,
        [GYM_A],
      );
      assert.ok(r.rows[0].occurred_at.getUTCFullYear() > 2000);
    });
  });
});

describe('secret non-leakage', () => {
  const secretPayload = {
    password: 'hunter2-fixture',
    otp: '123456',
    nested: { api_key: 'fixture-api-key', items: [{ refresh_token: 'fixture-refresh' }, `Bearer ${FAKE_JWT}`] },
    service_role_key: FAKE_SERVICE_KEY,
    note: `header was Authorization: Bearer abc.def.ghi and jwt ${FAKE_JWT}`,
    hmac_signature: 'deadbeef',
    safe: 'kept',
  };

  test('the database redacts secrets even when inserted raw by the service role', async () => {
    await as(service, async (c) => {
      const r = await c.query(
        `insert into public.audit_events (gym_id, actor_type, action, result, reason, metadata)
         values ($1, 'service', 'test.secret_probe', 'error', $2, $3::jsonb) returning metadata, reason`,
        [GYM_A, `failed with token ${FAKE_JWT} and Bearer sk_live_fixture`, JSON.stringify(secretPayload)],
      );
      const text = JSON.stringify(r.rows[0]);
      for (const s of ['hunter2-fixture', '123456', 'fixture-api-key', 'fixture-refresh', FAKE_JWT, FAKE_SERVICE_KEY, 'abc.def.ghi', 'deadbeef', 'sk_live_fixture']) {
        assert.ok(!text.includes(s), `leaked ${s}`);
      }
      assert.equal(r.rows[0].metadata.safe, 'kept');
      assert.equal(r.rows[0].metadata.password, '[REDACTED]');
    });
  });

  test('recordAuditEvent redacts known secrets before they reach SQL', async () => {
    await as(service, async (c) => {
      const id = await recordAuditEvent(
        c,
        {
          gymId: GYM_A,
          action: 'test.known_secret',
          result: 'error',
          reason: `upstream echoed ${FAKE_SERVICE_KEY}`,
          metadata: { upstream_body: `key=${FAKE_SERVICE_KEY}` },
        },
        [FAKE_SERVICE_KEY],
      );
      const { rows: [e] } = await c.query(`select metadata, reason from public.audit_events where id = $1`, [id]);
      assert.ok(!JSON.stringify(e).includes(FAKE_SERVICE_KEY));
    });
  });

  test('audit_events has no column that could store raw credentials', async () => {
    const cols = await rows<{ column_name: string }>(
      service,
      `select column_name from information_schema.columns where table_schema = 'public' and table_name = 'audit_events'`,
    );
    for (const c of cols) assert.doesNotMatch(c.column_name, /secret|token|password|key/i);
  });
});
