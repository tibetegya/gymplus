// W5 release gate, issue #3 AC1: one repeatable run proves the complete member
// journey on two isolated fixture gyms at the same time, through every
// integrated API mounted together behind the W5 instrumentation:
//   QR join -> themed home -> trusted device -> catalogue -> offline workout ->
//   reconnect (exactly-once, duplicate retry shown as synced) -> reception QR ->
//   check-in -> receptionist feed -> live pass -> pilot metrics.
// It also checks that the structured logs and metrics carry the pilot measures
// without identifiers, secrets or contact data (issue #3 AC4).
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { describe, test } from 'node:test';
import { entryView, MemoryOutboxStore, WorkoutOutbox } from '../../src/domain/workout-outbox.ts';
import type { CheckInResult, LivePass, ReceptionEvent } from '../../src/domain/access.ts';
import type { CatalogResponse } from '../../src/domain/exercise-catalog.ts';
import type { EventResult } from '../../src/domain/workouts.ts';
import { pilotMetrics } from '../../src/server/ops.ts';
import { DESK_A, DESK_B } from '../helpers/access.ts';
import { U } from '../helpers/db.ts';
import { createUser, freshDatabase, newDeviceSecret, SLUG_A, SLUG_B, UUID_RE } from '../helpers/onboarding.ts';
import { idem, pilotHarness } from '../helpers/pilot.ts';

const pool = await freshDatabase();
const h = pilotHarness(pool);
const { call } = h;

interface GymCase {
  slug: string;
  owner: string;
  tablet: string;
  desk: string;
  name: string;
  primaryColor: string;
  otherName: string;
  otherColor: string;
}

const GYMS: GymCase[] = [
  { slug: SLUG_A, owner: U.ownerA, tablet: U.staffA, desk: DESK_A, name: 'Kira Iron House', primaryColor: '#10B981', otherName: 'Ntinda', otherColor: '#2563EB' },
  { slug: SLUG_B, owner: U.ownerB, tablet: U.adminB, desk: DESK_B, name: 'Ntinda Strength Lab', primaryColor: '#2563EB', otherName: 'Kira', otherColor: '#10B981' },
];

interface JourneyResult {
  userId: string;
  device: string;
  tabletDevice: string;
  challenge: string;
  token: string;
  displayName: string;
}

async function journey(g: GymCase, fullName: string): Promise<JourneyResult> {
  // 1. Owner rotates the wall QR; a brand-new person previews it anonymously.
  const rotated = await call('POST', '/api/staff/join-tokens/rotate', { as: g.owner, gym: g.slug });
  assert.equal(rotated.status, 201, JSON.stringify(rotated.body));
  const token = (rotated.body as { token: string }).token;
  const preview = await call('POST', '/api/join/preview', { body: { token } });
  assert.equal(preview.status, 200);
  assert.equal((preview.body as { gym: { name: string } }).gym.name, g.name);

  // 2. Neon Auth sign-in (minted token), join, land in that gym only.
  const userId = await createUser(pool, 'w5journey');
  const joined = await call('POST', '/api/join', { as: userId, body: { via: 'qr', token } });
  assert.equal(joined.status, 201, JSON.stringify(joined.body));
  assert.deepEqual([(joined.body as { outcome: string }).outcome, (joined.body as { selector: string }).selector], ['joined', g.slug]);
  await pool.query('update public.profiles set full_name = $2 where id = $1', [userId, fullName]);

  // 3. Themed home for this gym and nothing of the other gym.
  const home = await call('GET', '/api/me/gym', { as: userId, gym: g.slug });
  assert.equal(home.status, 200);
  const homeText = JSON.stringify(home.body);
  assert.equal((home.body as { gym: { theme: { primaryColor: string } } }).gym.theme.primaryColor, g.primaryColor);
  for (const leak of [g.otherName, g.otherColor]) assert.ok(!homeText.includes(leak), `home leaked ${leak}`);
  assert.doesNotMatch(homeText, UUID_RE);

  // 4. First device is trusted; the plan is written server-side (payments are out of scope).
  const device = newDeviceSecret();
  const reg = await call('POST', '/api/me/devices', { as: userId, gym: g.slug, body: { device_secret: device, label: 'My phone' } });
  assert.equal((reg.body as { outcome: string }).outcome, 'trusted_first_device');
  await pool.query(
    `insert into public.subscriptions (gym_id, membership_id, plan_code, status, starts_on, expires_on)
     select m.gym_id, m.id, 'monthly', 'active', current_date, current_date + 30
       from public.gym_memberships m join public.gyms g on g.id = m.gym_id where m.user_id = $1 and g.slug = $2`,
    [userId, g.slug],
  );

  // 5. Catalogue for offline use (approved media or placeholder only).
  const catalog = await call('GET', '/api/workouts/exercises', { as: userId, gym: g.slug });
  assert.equal(catalog.status, 200);
  assert.ok((catalog.body as CatalogResponse).exercises.every((e) => e.media.kind === 'placeholder'));

  // 6. Workout logged with no network, synced once on reconnect, retry shown as synced.
  const box = new WorkoutOutbox(new MemoryOutboxStore());
  const session = randomUUID();
  await box.record(g.slug, session, { type: 'session_started', data: { title: 'Pilot day' } });
  await box.record(g.slug, session, { type: 'set_logged', data: { exercise_ref: 'opengym:barbell-back-squat', reps: 5, weight_kg: 50 } });
  await box.record(g.slug, session, { type: 'session_finished', data: {} });
  const offline = await box.flush({ push: async () => Promise.reject(new TypeError('Failed to fetch')) });
  assert.equal(offline.stopped, 'network');
  await box.retry();
  const synced = await box.flush(h.transportFor(userId));
  assert.deepEqual([synced.synced, synced.failed], [3, 0]);
  // The phone lost the response and resends the same batch: every event is a duplicate.
  const resend = await call('POST', '/api/me/workouts/events', { as: userId, gym: g.slug, body: { events: (await box.entries()).map((e) => e.event) } });
  assert.deepEqual((resend.body as { results: EventResult[] }).results.map((r) => r.status), ['duplicate', 'duplicate', 'duplicate']);
  assert.ok((await box.entries()).every((e) => entryView(e).badge === 'synced'));
  const stored = await pool.query(
    `select count(*)::int as n from public.workout_events w join public.gym_memberships m on m.id = w.membership_id where m.user_id = $1`, [userId]);
  assert.equal(stored.rows[0].n, 3, 'each client event stored exactly once');

  // 7. Reception: the tablet (trusted staff device) shows a live QR; the member scans it.
  const tabletDevice = newDeviceSecret();
  const tabletReg = await call('POST', '/api/me/devices', { as: g.tablet, gym: g.slug, body: { device_secret: tabletDevice, label: 'Front desk tablet' } });
  assert.equal((tabletReg.body as { outcome: string }).outcome, 'trusted_first_device', JSON.stringify(tabletReg.body));
  const issued = await call('POST', '/api/reception/challenges', { as: g.tablet, gym: g.slug, device: tabletDevice, body: { desk_ref: g.desk } });
  assert.equal(issued.status, 201, JSON.stringify(issued.body));
  const challenge = (issued.body as { challenge: string }).challenge;
  const key = idem();
  const checkIn = await call('POST', '/api/access/check-in', { as: userId, device, body: { challenge, idempotency_key: key } });
  assert.equal(checkIn.status, 200, JSON.stringify(checkIn.body));
  assert.deepEqual([(checkIn.body as CheckInResult).decision, (checkIn.body as CheckInResult).nextAction], ['granted', 'enter']);
  const retry = await call('POST', '/api/access/check-in', { as: userId, device, body: { challenge, idempotency_key: key } });
  assert.equal((retry.body as CheckInResult).replayed, true, 'a network retry returns the stored decision');

  // 8. The receptionist sees the minimal event; the member's live pass is ready but never an authorization.
  const displayName = `${fullName.split(' ')[0]} ${fullName.split(' ').at(-1)![0]}.`;
  const feed = await call('GET', '/api/reception/events', { as: g.tablet, gym: g.slug, device: tabletDevice, query: { desk_ref: g.desk } });
  const events = (feed.body as { events: ReceptionEvent[] }).events;
  assert.equal(events.length, 1, 'one check-in, one event (the replay wrote nothing)');
  assert.deepEqual([events[0]!.decision, events[0]!.memberDisplayName], ['granted', displayName]);
  const pass = await call('GET', '/api/me/pass', { as: userId, gym: g.slug, device });
  assert.deepEqual([(pass.body as { pass: LivePass }).pass.status, (pass.body as { pass: LivePass }).pass.authorizesEntry], ['ready', false]);

  return { userId, device, tabletDevice, challenge, token, displayName };
}

describe('W5 AC1: complete member journey across two isolated fixture gyms', () => {
  let results: JourneyResult[] = [];
  const startedAt = new Date(Date.now() - 60_000);

  test('both gyms run the whole journey concurrently and each stays inside its own tenant', async () => {
    results = await Promise.all([journey(GYMS[0]!, 'Amina Nakato Kato'), journey(GYMS[1]!, 'Brian Okello Mugisha')]);
    const [a, b] = results as [JourneyResult, JourneyResult];

    // Gym A's member cannot use gym B's desk (fresh QR) and gym B's tablet learns nothing about them.
    const bChallenge = await call('POST', '/api/reception/challenges', { as: U.adminB, gym: SLUG_B, device: b.tabletDevice, body: { desk_ref: DESK_B } });
    const cross = await call('POST', '/api/access/check-in', {
      as: a.userId, device: a.device, body: { challenge: (bChallenge.body as { challenge: string }).challenge, idempotency_key: idem() },
    });
    assert.deepEqual([cross.status, (cross.body as CheckInResult).reason, (cross.body as CheckInResult).nextAction], [403, 'tenant_mismatch', 'use_own_gym']);
    const feedB = (await call('GET', '/api/reception/events', { as: U.adminB, gym: SLUG_B, device: b.tabletDevice })).body as { events: ReceptionEvent[] };
    assert.ok(feedB.events.every((e) => e.memberDisplayName !== a.displayName), 'gym B feed never names gym A members');
    assert.ok(feedB.events.some((e) => e.reason === 'tenant_mismatch' && e.memberDisplayName === null));

    // Gym A's selector, token or workout pull never work for gym B's member.
    assert.equal((await call('GET', '/api/me/gym', { as: b.userId, gym: SLUG_A })).status, 403);
    assert.equal((await call('GET', '/api/me/workouts/events', { as: b.userId, gym: SLUG_A })).status, 403);
    const pulledB = (await call('GET', '/api/me/workouts/events', { as: b.userId, gym: SLUG_B })).body as { events: { idempotency_key: string }[] };
    assert.equal(pulledB.events.length, 3);
    assert.equal(h.unexpected.length, 0, 'no request in the journey hit an unexpected (500) error');
  });

  test('pilot metrics per gym match the journey, from database facts only', async () => {
    for (const g of GYMS) {
      const m = await pilotMetrics(pool, g.slug, startedAt, new Date(Date.now() + 60_000));
      assert.deepEqual(m.onboarding, { joined: 1, with_trusted_device: 1, with_first_check_in: 1, join_denied: 0 }, g.slug);
      assert.equal(m.check_ins.granted, 1);
      assert.equal(m.workouts.events_stored, 3);
      assert.equal(m.workouts.members_syncing, 1);
      assert.ok(m.check_ins.scan_to_decision_seconds_p50 !== null && m.check_ins.scan_to_decision_seconds_p50 >= 0);
      assert.doesNotMatch(JSON.stringify(m), UUID_RE, 'metrics carry no identifiers');
    }
    const b = await pilotMetrics(pool, SLUG_B, startedAt, new Date(Date.now() + 60_000));
    assert.deepEqual(b.check_ins.denied_by_reason, { tenant_mismatch: 1 });
  });

  test('structured events and counters carry the pilot measures and no identifiers or secrets', () => {
    const summary = h.obs.pilotSummary();
    assert.equal(summary.onboarding.joined, 2);
    assert.equal(summary.check_ins.granted, 2);
    assert.equal(summary.check_ins.denied, 1);
    assert.equal(summary.workout_sync.accepted, 6);
    assert.equal(summary.workout_sync.duplicate, 6);
    assert.equal(summary.workout_sync.duplicate_rate, 0.5);
    assert.equal(summary.workout_sync.failure_rate, 0);
    assert.ok(h.obs.metrics.total('gymplus_check_in_replays_total') >= 2);

    const text = JSON.stringify(h.records);
    assert.ok(h.records.some((r) => r.event === 'access.check_in' && r.decision === 'granted'));
    assert.ok(h.records.some((r) => r.event === 'onboarding.join' && r.outcome === 'joined'));
    assert.ok(h.records.some((r) => r.event === 'workout.sync' && r.duplicate === 3));
    assert.ok(h.records.every((r) => typeof r.request_id !== 'string' || /^[0-9a-f]{16}$/.test(r.request_id)));
    assert.doesNotMatch(text, UUID_RE, 'no user, membership, gym or device ids in logs');
    for (const r of results) {
      for (const secret of [r.device, r.tabletDevice, r.challenge, r.token]) assert.ok(!text.includes(secret), 'a credential reached the logs');
      assert.ok(!text.includes(r.displayName.split(' ')[0]!), 'a member name reached the logs');
    }
    assert.doesNotMatch(text, /@|\+256|eyJ/, 'no emails, phone numbers or JWTs in logs');
    const prom = h.obs.renderPrometheus();
    assert.match(prom, /gymplus_check_ins_total\{decision="granted",reason="none"\} 2/);
    assert.match(prom, /gymplus_workout_sync_events_total\{status="duplicate"\} 6/);
  });
});
