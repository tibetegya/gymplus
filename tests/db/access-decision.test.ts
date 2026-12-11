// W4 database contract: the access decision is atomic, single-use, TTL-bound,
// tenant-scoped and append-only; the receptionist feed carries minimum data
// and is visible only to that gym's front desk. Every test rolls back.
import assert from 'node:assert/strict';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { describe, test } from 'node:test';
import type { ClientBase } from 'pg';
import { receptionDisplayName } from '../../src/domain/access.ts';
import { anon, as, GYM_A, GYM_B, M, PERMISSION_DENIED, pool, rejects, rows, service, switchTo, U, user } from '../helpers/db.ts';

const DESK_A = 'a5000000-0000-4000-8000-000000000001';
const DESK_A_INACTIVE = 'a5000000-0000-4000-8000-000000000002';
const DESK_B = 'b5000000-0000-4000-8000-000000000001';
const DEVICE_A = 'fixtureDeviceHashA0000004'; // seeded trusted device of member A

const nonceHash = () => createHash('sha256').update(randomBytes(32)).digest('base64url');
const key = () => randomBytes(16).toString('base64url');

async function issue(c: ClientBase, gym = GYM_A, desk = DESK_A, ttl = 30): Promise<string> {
  const hash = nonceHash();
  await c.query('select * from private.access_issue_challenge($1, $2, $3, $4, $5)', [gym, desk, hash, ttl, U.staffA]);
  return hash;
}

interface Outcome {
  status: string;
  decision: string | null;
  reason: string | null;
  gym_id: string | null;
  membership_id: string | null;
  display_name: string | null;
  decision_id: string | null;
}
async function checkIn(c: ClientBase, userId: string, hash: string, device: string | null, idem = key(), gym: string | null = null): Promise<Outcome> {
  return (await c.query<Outcome>('select * from private.access_check_in($1, $2, $3, $4, $5)', [userId, hash, device, idem, gym])).rows[0]!;
}
/** Fixture manipulation as the migration owner, then back to the server role. */
async function asOwner(c: ClientBase, sql: string, params: unknown[] = []): Promise<void> {
  await c.query('reset role');
  await c.query(sql, params);
  await switchTo(c, service);
}
const count = async (c: ClientBase, table: string) => (await c.query<{ n: number }>(`select count(*)::int as n from public.${table}`)).rows[0]!.n;

describe('access decision (private.access_check_in)', () => {
  test('a valid member with a trusted device and live entitlement is granted; decision, event and audit are written together', async () => {
    await as(service, async (c) => {
      const hash = await issue(c);
      const out = await checkIn(c, U.memberA, hash, DEVICE_A);
      assert.deepEqual([out.status, out.decision, out.reason, out.gym_id, out.membership_id], ['decided', 'granted', null, GYM_A, M.memberA]);
      assert.equal(out.display_name, 'Fixture A.');
      const ev = await c.query('select * from public.reception_events where decision_id = $1', [out.decision_id]);
      assert.equal(ev.rows[0].decision, 'granted');
      assert.equal(ev.rows[0].desk_id, DESK_A);
      const audit = await c.query(`select actor_user_id, result, target_id from public.audit_events where action = 'access.check_in' and target_id = $1`, [out.decision_id]);
      assert.deepEqual(audit.rows, [{ actor_user_id: U.memberA, result: 'success', target_id: out.decision_id }]);
    });
  });

  test('expired entitlement is denied with a renewal next step', async () => {
    await as(service, async (c) => {
      await asOwner(c, `insert into public.device_registrations (gym_id, membership_id, device_key_hash, status) values ($1, $2, 'expiredDeviceHash000001', 'trusted')`, [GYM_A, M.expiredA]);
      const out = await checkIn(c, U.expiredA, await issue(c), 'expiredDeviceHash000001');
      assert.deepEqual([out.decision, out.reason], ['denied', 'entitlement_expired']);
      await asOwner(c, `delete from public.subscriptions where membership_id = $1`, [M.expiredA]);
      const none = await checkIn(c, U.expiredA, await issue(c), 'expiredDeviceHash000001');
      assert.deepEqual([none.decision, none.reason], ['denied', 'no_entitlement']);
    });
  });

  test('the tablet\'s renewal date ignores cancelled, suspended and pending plans', async () => {
    await as(service, async (c) => {
      await asOwner(c, `insert into public.subscriptions (gym_id, membership_id, plan_code, status, starts_on, expires_on)
                        values ($1, $2, 'annual', 'cancelled', current_date - 1, current_date + 300),
                               ($1, $2, 'annual', 'pending', current_date - 1, current_date + 400)`, [GYM_A, M.memberA]);
      const out = await checkIn(c, U.memberA, await issue(c), DEVICE_A);
      assert.equal(out.decision, 'granted');
      const ev = await c.query(`select entitlement_expires_on = current_date + 20 as live_plan from public.reception_events where decision_id = $1`, [out.decision_id]);
      assert.equal(ev.rows[0].live_plan, true, 'shows the active plan, not the later cancelled/pending one');
    });
  });

  test('device state mirrors W2 deviceTrustState: none, unknown, pending, revoked, mismatch', async () => {
    await as(service, async (c) => {
      assert.equal((await checkIn(c, U.memberA, await issue(c), null)).reason, 'no_device_presented');
      assert.equal((await checkIn(c, U.memberA, await issue(c), 'someOtherDeviceHash0001')).reason, 'device_mismatch');
      await asOwner(c, `insert into public.device_registrations (gym_id, membership_id, device_key_hash, status) values ($1, $2, 'pendingDeviceHash000001', 'pending')`, [GYM_A, M.memberA]);
      assert.equal((await checkIn(c, U.memberA, await issue(c), 'pendingDeviceHash000001')).reason, 'device_pending_approval');
      await asOwner(c, `update public.device_registrations set status = 'revoked' where device_key_hash = $1`, [DEVICE_A]);
      assert.equal((await checkIn(c, U.memberA, await issue(c), DEVICE_A)).reason, 'device_revoked');
      // No trusted device left at all -> not registered rather than mismatch.
      assert.equal((await checkIn(c, U.memberA, await issue(c), 'someOtherDeviceHash0001')).reason, 'device_not_registered');
    });
  });

  test('a challenge is single-use: a second presentation (other key, other member) is rejected and writes no decision', async () => {
    await as(service, async (c) => {
      const hash = await issue(c);
      assert.equal((await checkIn(c, U.memberA, hash, DEVICE_A)).decision, 'granted');
      const decisions = await count(c, 'access_decisions');
      const events = await count(c, 'reception_events');
      const again = await checkIn(c, U.memberA, hash, DEVICE_A);
      assert.deepEqual([again.status, again.reason], ['rejected', 'challenge_used']);
      const other = await checkIn(c, U.dual, hash, null);
      assert.deepEqual([other.status, other.reason], ['rejected', 'challenge_used']);
      assert.equal(await count(c, 'access_decisions'), decisions);
      assert.equal(await count(c, 'reception_events'), events);
    });
  });

  test('an idempotent retry returns the stored decision; reusing the key for another challenge is rejected', async () => {
    await as(service, async (c) => {
      const hash = await issue(c);
      const idem = key();
      const first = await checkIn(c, U.memberA, hash, DEVICE_A, idem);
      const retry = await checkIn(c, U.memberA, hash, DEVICE_A, idem);
      assert.deepEqual([retry.status, retry.decision, retry.decision_id, retry.display_name], ['replayed', 'granted', first.decision_id, 'Fixture A.']);
      const reuse = await checkIn(c, U.memberA, await issue(c), DEVICE_A, idem);
      assert.deepEqual([reuse.status, reuse.reason], ['rejected', 'idempotency_key_reused']);
      assert.equal((await c.query('select count(*)::int as n from public.access_decisions where user_id = $1', [U.memberA])).rows[0].n, 1);
    });
  });

  test('expired, retired and unknown challenges are rejected and audited', async () => {
    await as(service, async (c) => {
      const old = await issue(c);
      await asOwner(c, `update public.access_challenges set expires_at = issued_at + interval '1 millisecond' where nonce_hash = $1`, [old]);
      assert.equal((await checkIn(c, U.memberA, old, DEVICE_A)).reason, 'challenge_expired');
      // Issuing a new challenge for the desk retires the previous live one.
      const first = await issue(c);
      await issue(c);
      assert.equal((await checkIn(c, U.memberA, first, DEVICE_A)).reason, 'challenge_expired');
      assert.equal((await checkIn(c, U.memberA, nonceHash(), DEVICE_A)).reason, 'invalid_challenge');
      const audited = await c.query(`select reason from public.audit_events where action = 'access.check_in' and actor_user_id = $1 and result = 'denied' `, [U.memberA]);
      // One transaction: occurred_at ties, so compare as a multiset.
      assert.deepEqual(audited.rows.map((r) => r.reason).sort(), ['challenge_expired', 'challenge_expired', 'invalid_challenge']);
    });
  });

  test('cross-tenant: another gym\'s member is denied as tenant_mismatch and the desk learns nothing about them', async () => {
    await as(service, async (c) => {
      const out = await checkIn(c, U.memberB, await issue(c), 'fixtureDeviceHashB0000004');
      assert.deepEqual([out.decision, out.reason, out.membership_id, out.display_name], ['denied', 'tenant_mismatch', null, null]);
      const ev = await c.query('select member_display_name, entitlement_expires_on, gym_id from public.reception_events where decision_id = $1', [out.decision_id]);
      assert.deepEqual(ev.rows[0], { member_display_name: null, entitlement_expires_on: null, gym_id: GYM_A });
      // A member of both gyms whose app selected gym B cannot use gym A's challenge.
      const multi = await checkIn(c, U.multi, await issue(c), null, key(), GYM_B);
      assert.equal(multi.reason, 'tenant_mismatch');
      // A pending invitee is inactive and, before consent, anonymous to the desk.
      const invitee = randomUUID();
      await asOwner(c, `insert into auth.users (id, email) values ($1, 'w4-invitee@fixture.invalid')`, [invitee]);
      await asOwner(c, `insert into public.profiles (id, full_name) values ($1, 'Pending Invitee')`, [invitee]);
      await asOwner(c, `insert into public.gym_memberships (gym_id, user_id, role, status) values ($1, $2, 'member', 'invited')`, [GYM_A, invitee]);
      const invited = await checkIn(c, invitee, await issue(c), null);
      assert.deepEqual([invited.reason, invited.display_name], ['membership_inactive', null]);
      const shown = await c.query('select member_display_name from public.reception_events where decision_id = $1', [invited.decision_id]);
      assert.equal(shown.rows[0].member_display_name, null);
      // An ex-member (ended) of gym B is refused at B as inactive, not granted.
      const ended = await checkIn(c, U.dual, await issue(c, GYM_B, DESK_B), null);
      assert.equal(ended.reason, 'membership_inactive');
    });
  });

  test('role violation: staff and trainers cannot check in with a member pass', async () => {
    await as(service, async (c) => {
      assert.equal((await checkIn(c, U.staffA, await issue(c), null)).reason, 'role_not_eligible');
      assert.equal((await checkIn(c, U.multi, await issue(c, GYM_B, DESK_B), null)).reason, 'role_not_eligible');
    });
  });

  test('challenge issuance is bounded: TTL cap, own-gym active desks only', async () => {
    await as(service, async (c) => {
      await assert.rejects(c.query('select * from private.access_issue_challenge($1, $2, $3, 121, null)', [GYM_A, DESK_A, nonceHash()]), /invalid challenge ttl/);
    });
    await as(service, async (c) => {
      await assert.rejects(c.query('select * from private.access_issue_challenge($1, $2, $3, 30, null)', [GYM_B, DESK_A, nonceHash()]), /desk not found/);
    });
    await as(service, async (c) => {
      await assert.rejects(c.query('select * from private.access_issue_challenge($1, $2, $3, 30, null)', [GYM_A, DESK_A_INACTIVE, nonceHash()]), /desk not found/);
    });
    await rejects(service, `insert into public.access_challenges (gym_id, desk_id, nonce_hash, expires_at) values ($1, $2, $3, now() + interval '10 minutes')`, [GYM_A, DESK_A, nonceHash()], '42501');
  });
});

describe('append-only and tamper resistance', () => {
  test('decisions and reception events cannot be updated or deleted, even by the server role', async () => {
    await as(service, async (c) => {
      const out = await checkIn(c, U.memberA, await issue(c), DEVICE_A);
      await c.query('savepoint s');
      await assert.rejects(c.query('update public.access_decisions set decision = $1 where id = $2', ['denied', out.decision_id]), /permission denied|append-only/);
      await c.query('rollback to savepoint s');
      await assert.rejects(c.query('delete from public.reception_events where decision_id = $1', [out.decision_id]), /permission denied|append-only/);
    });
  });

  test('a consumed challenge cannot be reset and an expiry cannot be extended (superuser included)', async () => {
    await as(service, async (c) => {
      const hash = await issue(c);
      await checkIn(c, U.memberA, hash, DEVICE_A);
      await c.query('reset role');
      await c.query('savepoint s');
      await assert.rejects(c.query('update public.access_challenges set consumed_at = null where nonce_hash = $1', [hash]), /already consumed/);
      await c.query('rollback to savepoint s');
      await assert.rejects(c.query(`update public.access_challenges set expires_at = expires_at + interval '1 second' where nonce_hash = $1`, [hash]), /cannot be extended/);
      await c.query('rollback to savepoint s');
      await assert.rejects(c.query('delete from public.access_decisions'), /append-only/);
    });
  });
});

describe('RLS and privileges for W4 tables', () => {
  async function withDecision<T>(fn: (c: ClientBase) => Promise<T>): Promise<T> {
    return as(service, async (c) => {
      await checkIn(c, U.memberA, await issue(c), DEVICE_A);
      await checkIn(c, U.memberB, await issue(c, GYM_B, DESK_B), 'fixtureDeviceHashB0000004');
      return fn(c);
    });
  }

  test('reception events: only that gym\'s owner/admin/staff see them; members, other gyms and anon do not', async () => {
    await withDecision(async (c) => {
      const seen = async (who: string) => {
        await switchTo(c, user(who));
        const r = await c.query<{ gym_id: string }>('select gym_id from public.reception_events');
        await switchTo(c, service);
        return [...new Set(r.rows.map((x) => x.gym_id))];
      };
      assert.deepEqual(await seen(U.staffA), [GYM_A]);
      assert.deepEqual(await seen(U.ownerA), [GYM_A]);
      assert.deepEqual(await seen(U.adminB), [GYM_B]);
      assert.deepEqual(await seen(U.memberA), []);
      assert.deepEqual(await seen(U.outsider), []);
    });
    await rejects(anon, 'select 1 from public.reception_events', [], '42501', PERMISSION_DENIED);
  });

  test('decision log: a member sees only their own; front-desk staff do not see it; owners see their gym only', async () => {
    await withDecision(async (c) => {
      await switchTo(c, user(U.memberA));
      assert.deepEqual((await c.query('select membership_id from public.access_decisions')).rows.map((r) => r.membership_id), [M.memberA]);
      await switchTo(c, user(U.staffA));
      assert.equal((await c.query('select 1 from public.access_decisions')).rowCount, 0);
      await switchTo(c, user(U.ownerB));
      assert.deepEqual([...new Set((await c.query('select gym_id from public.access_decisions')).rows.map((r) => r.gym_id))], [GYM_B]);
    });
  });

  test('clients cannot read the decision subject, challenges, or call the decision functions', async () => {
    await rejects(user(U.ownerA), 'select user_id from public.access_decisions', [], '42501', PERMISSION_DENIED);
    await rejects(user(U.ownerA), 'select idempotency_key from public.access_decisions', [], '42501', PERMISSION_DENIED);
    await rejects(user(U.staffA), 'select 1 from public.access_challenges', [], '42501', PERMISSION_DENIED);
    await rejects(user(U.memberA), 'select * from private.access_check_in($1, $2, null, $3, null)', [U.memberA, nonceHash(), key()], '42501', PERMISSION_DENIED);
    await rejects(user(U.staffA), 'select * from private.access_issue_challenge($1, $2, $3, 30, null)', [GYM_A, DESK_A, nonceHash()], '42501', PERMISSION_DENIED);
    await rejects(user(U.staffA), `insert into public.reception_events (gym_id, desk_id, decision_id, decision) values ($1, $2, gen_random_uuid(), 'granted')`, [GYM_A, DESK_A], '42501', PERMISSION_DENIED);
    await rejects(user(U.ownerA), `insert into public.reception_desks (gym_id, label) values ($1, 'x')`, [GYM_A], '42501', PERMISSION_DENIED);
  });

  test('desks: visible to that gym\'s front desk only', async () => {
    assert.deepEqual((await rows<{ id: string }>(user(U.staffA), 'select id from public.reception_desks order by id')).map((r) => r.id), [DESK_A, DESK_A_INACTIVE]);
    assert.deepEqual(await rows(user(U.memberA), 'select id from public.reception_desks'), []);
    assert.deepEqual((await rows<{ id: string }>(user(U.ownerB), 'select id from public.reception_desks')).map((r) => r.id), [DESK_B]);
  });

  test('reception_events is published to Supabase Realtime with only minimal columns granted to clients', async () => {
    const pub = await rows(service, `select 1 from pg_publication_tables where pubname = 'supabase_realtime' and schemaname = 'public' and tablename = 'reception_events'`);
    assert.equal(pub.length, 1);
    const { rows: cols } = await pool.query<{ column_name: string }>(
      `select column_name from information_schema.column_privileges
        where table_schema = 'public' and table_name = 'reception_events' and grantee = 'authenticated' and privilege_type = 'SELECT' order by 1`,
    );
    assert.deepEqual(cols.map((r) => r.column_name), ['decision', 'desk_id', 'entitlement_expires_on', 'gym_id', 'id', 'member_display_name', 'occurred_at', 'reason']);
  });
});

test('display-name minimisation matches between SQL and the client contract', async () => {
  const names = ['Grace Nakato Achieng', 'Okello', '  Amina   Ssebagala ', '', null, 'Fixture Member A', 'jean-paul mukasa'];
  for (const name of names) {
    const { rows: [r] } = await pool.query<{ v: string | null }>('select private.reception_display_name($1) as v', [name]);
    assert.equal(r!.v, receptionDisplayName(name), String(name));
  }
});
