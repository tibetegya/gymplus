// W5 concurrency hardening across integrated paths: double taps and parallel
// tabs must converge to one correct state with no 409/500 the member did not
// cause, and erasure must stop access atomically.
import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import type { CheckInResult } from '../../src/domain/access.ts';
import { eraseMemberPersonalData } from '../../src/server/ops.ts';
import { DESK_A } from '../helpers/access.ts';
import { U } from '../helpers/db.ts';
import { createUser, freshDatabase, newDeviceSecret, SLUG_A } from '../helpers/onboarding.ts';
import { idem, pilotHarness } from '../helpers/pilot.ts';

const pool = await freshDatabase();
const h = pilotHarness(pool);
const { call } = h;

async function token(): Promise<string> {
  return ((await call('POST', '/api/staff/join-tokens/rotate', { as: U.ownerA, gym: SLUG_A })).body as { token: string }).token;
}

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
    assert.equal(h.unexpected.length, 0);
  });
});
