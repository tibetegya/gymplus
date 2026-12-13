// W5 deterministic rehearsal seed (supabase/pilot/rehearsal_seed.sql): applies
// cleanly on top of the fixture, is identical on every application, keeps its
// published workout keys canonical, and drives the receptionist rehearsal
// through the real APIs with the documented device secrets.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { describe, test } from 'node:test';
import type pg from 'pg';
import { computeIdempotencyKey, type WorkoutEventBody } from '../../src/domain/workouts.ts';
import type { CheckInResult, ReceptionEvent } from '../../src/domain/access.ts';
import { pilotMetrics } from '../../src/server/ops.ts';
import { freshDatabase, newDeviceSecret } from '../helpers/onboarding.ts';
import { idem, pilotHarness } from '../helpers/pilot.ts';

const SEED = readFileSync(new URL('../../supabase/pilot/rehearsal_seed.sql', import.meta.url), 'utf8');
const R1 = 'rehearsal-gym-kololo';
const R2 = 'rehearsal-gym-ntinda';
const id = (prefix: string, n: number) => `${prefix}000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const secret = (label: string) => `rehearsal-only-device-secret-${label}`.padEnd(48, '0');

async function seeded(): Promise<pg.Pool> {
  const pool = await freshDatabase();
  await pool.query(SEED);
  return pool;
}

/** Business content of the seeded rows, without server-assigned timestamps or random audit ids. */
async function contentDigest(pool: pg.Pool): Promise<string> {
  const ts = `array['created_at','updated_at','registered_at','trusted_at','revoked_at','received_at','decided_at','occurred_at','issued_at','expires_at','consumed_at','status_changed_at']`;
  const parts: string[] = [];
  for (const table of ['gyms', 'profiles', 'gym_memberships', 'subscriptions', 'device_registrations', 'reception_desks', 'workout_events', 'gym_onboarding_settings']) {
    const { rows } = await pool.query(`select md5(string_agg((to_jsonb(t) - ${ts})::text, '|' order by (to_jsonb(t) - ${ts})::text)) as d from public.${table} t`);
    parts.push(`${table}:${rows[0].d}`);
  }
  const { rows } = await pool.query(`select string_agg(decision || ':' || coalesce(reason, '-'), ',' order by idempotency_key) as d from public.access_decisions`);
  parts.push(`decisions:${rows[0].d}`);
  return parts.join('\n');
}

describe('rehearsal seed', () => {
  test('is deterministic: two independent applications produce identical business data', async () => {
    const [a, b] = [await seeded(), await seeded()];
    assert.equal(await contentDigest(a), await contentDigest(b));
  });

  test('its workout events carry canonical idempotency keys bound to their gym', async () => {
    const pool = await seeded();
    const { rows } = await pool.query(
      `select g.slug, w.event_id, w.session_id, w.occurred_at, w.client_seq, w.event_type, w.data, w.idempotency_key
         from public.workout_events w join public.gyms g on g.id = w.gym_id where g.slug like 'rehearsal-%' order by g.slug, w.member_seq`);
    assert.equal(rows.length, 6);
    for (const r of rows) {
      const body = { event_id: r.event_id, session_id: r.session_id, occurred_at: (r.occurred_at as Date).toISOString(), client_seq: Number(r.client_seq), type: r.event_type, data: r.data } as WorkoutEventBody;
      assert.equal(await computeIdempotencyKey(r.slug, body), r.idempotency_key, `${r.slug} ${r.event_id}`);
    }
  });

  test('drives the receptionist rehearsal through the real APIs, and the two rehearsal gyms stay isolated', async () => {
    const pool = await seeded();
    const { call } = pilotHarness(pool);
    const tablet = { as: id('f1', 2), gym: R1, device: secret('reception-r1') };
    const issue = async () => ((await call('POST', '/api/reception/challenges', { ...tablet, body: { desk_ref: 'f1500000-0000-4000-8000-000000000001' } })).body as { challenge: string }).challenge;
    const scan = async (user: string, device: string) =>
      (await call('POST', '/api/access/check-in', { as: user, device, body: { challenge: await issue(), idempotency_key: idem() } })).body as CheckInResult;

    assert.deepEqual([(await scan(id('f1', 3), secret('ready-r1'))).decision], ['granted']);
    assert.equal((await scan(id('f1', 4), secret('lapsed-r1'))).reason, 'entitlement_expired');
    assert.equal((await scan(id('f1', 5), secret('pending-new-r1'))).reason, 'device_pending_approval');
    assert.equal((await scan(id('f1', 6), newDeviceSecret())).reason, 'device_not_registered');
    assert.equal((await scan(id('f1', 7), secret('suspended-r1'))).reason, 'membership_inactive');
    assert.equal((await scan(id('f2', 3), secret('ready-r2'))).reason, 'tenant_mismatch');
    assert.equal((await scan('f9000000-0000-4000-8000-000000000001', secret('dual-r1'))).decision, 'granted');

    const feed = (await call('GET', '/api/reception/events', tablet)).body as { events: ReceptionEvent[] };
    assert.ok(feed.events.some((e) => e.memberDisplayName === 'Rehema R.' && e.decision === 'granted'));
    assert.ok(feed.events.every((e) => e.memberDisplayName !== 'Robert R.'), 'R1 tablet never names an R2-only member');

    // R2's receptionist cannot use R1's desk or selector.
    const r2 = { as: id('f2', 2), device: secret('reception-r2') };
    assert.equal((await call('POST', '/api/reception/challenges', { ...r2, gym: R2, body: { desk_ref: 'f1500000-0000-4000-8000-000000000001' } })).status, 404);
    assert.equal((await call('GET', '/api/reception/events', { ...r2, gym: R1 })).status, 403);

    // The fresh user joins R2 (QR only) after the owner rotates the wall QR.
    const token = ((await call('POST', '/api/staff/join-tokens/rotate', { as: id('f2', 1), gym: R2 })).body as { token: string }).token;
    assert.equal((await call('POST', '/api/join', { as: 'f9000000-0000-4000-8000-000000000002', body: { via: 'directory', gym: R2 } })).status, 403);
    assert.equal((await call('POST', '/api/join', { as: 'f9000000-0000-4000-8000-000000000002', body: { via: 'qr', token } })).status, 201);

    const m = await pilotMetrics(pool, R1, new Date(Date.now() - 3_600_000), new Date(Date.now() + 60_000));
    assert.ok(m.check_ins.granted >= 3 && m.check_ins.denied >= 6);
    assert.equal(m.workouts.events_stored, 3);
  });
});
