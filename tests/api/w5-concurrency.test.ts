// W5 concurrency hardening across integrated paths: double taps and parallel
// tabs must converge to one correct state with no 409/500 the member did not
// cause, and erasure must stop access atomically.
import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import type { CheckInResult } from '../../src/domain/access.ts';
import { eraseMemberPersonalData } from '../../src/server/ops.ts';
import { DESK_A } from '../helpers/access.ts';
import { U } from '../helpers/db.ts';
import { createUser, freshDatabase, newDeviceSecret, registerIdentity, SLUG_A, SLUG_B } from '../helpers/onboarding.ts';
import { idem, pilotHarness } from '../helpers/pilot.ts';

const pool = await freshDatabase();
const h = pilotHarness(pool);
const { call } = h;

async function token(owner: string = U.ownerA, slug: string = SLUG_A): Promise<string> {
  return ((await call('POST', '/api/staff/join-tokens/rotate', { as: owner, gym: slug })).body as { token: string }).token;
}

const activeMemberships = async (userId: string): Promise<number> =>
  (await pool.query<{ n: number }>(`select count(*)::int as n from public.gym_memberships where user_id = $1 and status <> 'ended'`, [userId])).rows[0]!.n;

async function joinedMember(): Promise<{ userId: string; device: string }> {
  const userId = await createUser(pool, 'w5race');
  assert.equal((await call('POST', '/api/join', { as: userId, body: { via: 'qr', token: await token() } })).status, 201);
  await pool.query(
    `insert into public.subscriptions (gym_id, membership_id, plan_code, status, starts_on, expires_on)
     select gym_id, id, 'monthly', 'active', current_date, current_date + 30 from public.gym_memberships where user_id = $1`, [userId]);
  const device = newDeviceSecret();
  assert.equal((await call('POST', '/api/me/devices', { as: userId, gym: SLUG_A, body: { device_secret: device } })).status, 201);
  return { userId, device };
}

let tablet = '';
async function liveChallenge(): Promise<string> {
  if (!tablet) {
    tablet = newDeviceSecret();
    await call('POST', '/api/me/devices', { as: U.staffA, gym: SLUG_A, body: { device_secret: tablet } });
  }
  const res = await call('POST', '/api/reception/challenges', { as: U.staffA, gym: SLUG_A, device: tablet, body: { desk_ref: DESK_A } });
  assert.equal(res.status, 201, JSON.stringify(res.body));
  return (res.body as { challenge: string }).challenge;
}

describe('double taps and parallel tabs', () => {
  test('eight simultaneous joins by one person create one membership and all succeed (regression: was 409 join_conflict_retry)', async () => {
    // A person who already has a profile (e.g. a member of another gym, or a
    // returning visitor). A brand-new profile insert happens to serialise the
    // race; an existing profile does not.
    const userId = await createUser(pool, 'w5double');
    await registerIdentity(pool, userId);
    await pool.query(`insert into public.profiles (id, full_name) values ($1, 'Double Tap')`, [userId]);
    const qr = await token();
    const results = await Promise.all(Array.from({ length: 8 }, () => call('POST', '/api/join', { as: userId, body: { via: 'qr', token: qr } })));
    const statuses = results.map((r) => r.status).sort();
    assert.ok(statuses.every((s) => s === 200 || s === 201), `statuses: ${statuses}`);
    assert.equal(statuses.filter((s) => s === 201).length, 1, 'exactly one request created the membership');
    assert.ok(results.filter((r) => r.status === 200).every((r) => (r.body as { outcome: string }).outcome === 'already_member'));
    const rows = await pool.query('select count(*)::int as n from public.gym_memberships where user_id = $1', [userId]);
    assert.equal(rows.rows[0].n, 1);
  });

  test('two phones registering at once: exactly one becomes the trusted first device', async () => {
    const userId = await createUser(pool, 'w5devices');
    assert.equal((await call('POST', '/api/join', { as: userId, body: { via: 'qr', token: await token() } })).status, 201);
    const results = await Promise.all(Array.from({ length: 4 }, () =>
      call('POST', '/api/me/devices', { as: userId, gym: SLUG_A, body: { device_secret: newDeviceSecret() } })));
    const outcomes = results.map((r) => (r.body as { outcome: string }).outcome).sort();
    assert.equal(outcomes.filter((o) => o === 'trusted_first_device').length, 1, outcomes.join(','));
    assert.ok(outcomes.filter((o) => o !== 'trusted_first_device').every((o) => o === 'pending_approval'), outcomes.join(','));
    const trusted = await pool.query(
      `select count(*)::int as n from public.device_registrations d join public.gym_memberships m on m.id = d.membership_id
        where m.user_id = $1 and d.status = 'trusted'`, [userId]);
    assert.equal(trusted.rows[0].n, 1);
  });

  test('a double-tapped scan (same key, same QR, in parallel) records one decision; every reply says granted', async () => {
    const m = await joinedMember();
    const challenge = await liveChallenge();
    const key = idem();
    const results = await Promise.all(Array.from({ length: 6 }, () =>
      call('POST', '/api/access/check-in', { as: m.userId, device: m.device, body: { challenge, idempotency_key: key } })));
    assert.ok(results.every((r) => r.status === 200 && (r.body as CheckInResult).decision === 'granted'), JSON.stringify(results.map((r) => r.body)));
    assert.equal(results.filter((r) => !(r.body as CheckInResult).replayed).length, 1);
    const decisions = await pool.query('select count(*)::int as n from public.access_decisions where user_id = $1', [m.userId]);
    assert.equal(decisions.rows[0].n, 1);
  });

  test('two different members racing for one QR: one decision, the other is told to rescan', async () => {
    const [a, b] = [await joinedMember(), await joinedMember()];
    const challenge = await liveChallenge();
    const results = await Promise.all([a, b].map((m) =>
      call('POST', '/api/access/check-in', { as: m.userId, device: m.device, body: { challenge, idempotency_key: idem() } })));
    const statuses = results.map((r) => r.status).sort();
    assert.deepEqual(statuses, [200, 409]);
    assert.equal((results.find((r) => r.status === 409)!.body as CheckInResult).nextAction, 'rescan');
  });
});

describe('erasure versus live access', () => {
  test('after erasure the member is refused at the desk and the pass, and their old feed rows lose the name', async () => {
    const m = await joinedMember();
    await pool.query(`update public.profiles set full_name = 'Erin Example Person' where id = $1`, [m.userId]);
    assert.equal((await call('POST', '/api/access/check-in', { as: m.userId, device: m.device, body: { challenge: await liveChallenge(), idempotency_key: idem() } })).status, 200);
    const [result] = await Promise.all([
      eraseMemberPersonalData(pool, m.userId, 'DPR-RACE-1'),
      call('GET', '/api/me/pass', { as: m.userId, gym: SLUG_A, device: m.device }),
    ]);
    assert.equal(result.memberships_ended, 1);
    const denied = await call('POST', '/api/access/check-in', { as: m.userId, device: m.device, body: { challenge: await liveChallenge(), idempotency_key: idem() } });
    assert.equal(denied.status, 403);
    assert.equal((await call('GET', '/api/me/pass', { as: m.userId, gym: SLUG_A, device: m.device })).status, 403);
    const feed = (await call('GET', '/api/reception/events', { as: U.staffA, gym: SLUG_A, device: tablet })).body as { events: { memberDisplayName: string | null }[] };
    assert.ok(feed.events.every((e) => e.memberDisplayName !== 'Erin P.'), 'the erased member is no longer named on the tablet');
    assert.equal(h.unexpected.length, 0, h.unexpected.map(String).join('; '));
  });
});

describe('erasure versus a new join (shared per-member lock)', () => {
  test('a join that arrives while an erasure holds the member lock waits, then is refused with account_erased', async () => {
    const m = await joinedMember();
    const qrB = await token(U.ownerB, SLUG_B);
    const eraser = await pool.connect();
    try {
      await eraser.query('begin');
      // The erasure transaction has taken the lock and is mid-way (not committed).
      await eraser.query('select private.lock_member($1)', [m.userId]);
      let settled = false;
      const join = call('POST', '/api/join', { as: m.userId, body: { via: 'qr', token: qrB } }).finally(() => { settled = true; });
      await new Promise((r) => setTimeout(r, 400));
      assert.equal(settled, false, 'the join must wait for the erasure to finish');
      await eraser.query(`select private.erase_member_personal_data($1, 'DPR-LOCK-1')`, [m.userId]);
      await eraser.query('commit');
      const res = await join;
      assert.deepEqual([res.status, (res.body as { error: string }).error], [403, 'account_erased']);
    } finally {
      eraser.release();
    }
    assert.equal(await activeMemberships(m.userId), 0);
    const denied = await pool.query(`select reason from public.audit_events where action = 'onboarding.join_denied' and actor_user_id = $1`, [m.userId]);
    assert.deepEqual(denied.rows, [{ reason: 'account_erased' }]);
  });

  test('a join that took the lock first commits, and the waiting erasure then ends that new membership too', async () => {
    const m = await joinedMember();
    const joiner = await pool.connect();
    try {
      await joiner.query('begin');
      await joiner.query('select private.lock_member($1)', [m.userId]);
      // Simulate the join's insert inside its locked transaction.
      await joiner.query(`insert into public.gym_memberships (gym_id, user_id, role, status) select id, $1, 'member', 'active' from public.gyms where slug = $2`, [m.userId, SLUG_B]);
      let settled = false;
      const erase = eraseMemberPersonalData(pool, m.userId, 'DPR-LOCK-2').finally(() => { settled = true; });
      await new Promise((r) => setTimeout(r, 400));
      assert.equal(settled, false, 'the erasure must wait for the join to finish');
      await joiner.query('commit');
      const result = await erase;
      assert.equal(result.memberships_ended, 2, 'both the old and the just-committed membership are ended');
    } finally {
      joiner.release();
    }
    assert.equal(await activeMemberships(m.userId), 0);
  });

  test('racing erasure against a join to another gym never leaves an erased person with an active membership (20 rounds)', async () => {
    const outcomes = new Map<string, number>();
    for (let round = 0; round < 20; round++) {
      const m = await joinedMember();
      const qrB = await token(U.ownerB, SLUG_B);
      const [join] = await Promise.all([
        call('POST', '/api/join', { as: m.userId, body: { via: 'qr', token: qrB } }),
        eraseMemberPersonalData(pool, m.userId, `DPR-RACE-${round}`),
      ]);
      const key = `${join.status}:${(join.body as { error?: string; outcome?: string }).error ?? (join.body as { outcome?: string }).outcome}`;
      outcomes.set(key, (outcomes.get(key) ?? 0) + 1);
      assert.ok(join.status === 201 || (join.status === 403 && (join.body as { error: string }).error === 'account_erased'), JSON.stringify(join.body));
      assert.equal(await activeMemberships(m.userId), 0, `round ${round}: ${key}`);
    }
    assert.equal(h.unexpected.length, 0, `${[...outcomes].join(',')} ${h.unexpected.map(String).join('; ')}`);
  });
});
