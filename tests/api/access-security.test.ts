// W4 security: replay, duplicate and concurrent requests, expiry, rate limits,
// cross-tenant use and role/device violations (AC3 and the denied states).
import assert from 'node:assert/strict';
import { before, describe, test } from 'node:test';
import { randomBytes } from 'node:crypto';
import type { CheckInResult } from '../../src/domain/access.ts';
import { hashChallenge } from '../../src/server/access/challenges.ts';
import { GYM_A, U } from '../helpers/db.ts';
import { accessHarness, DESK_A, DESK_A_INACTIVE, DESK_B, idemKey } from '../helpers/access.ts';
import { auditFor, freshDatabase, newDeviceSecret, SLUG_A, SLUG_B } from '../helpers/onboarding.ts';

const pool = await freshDatabase();
const h = accessHarness(pool, {
  limits: { check_in_user: { limit: 1000, windowSeconds: 60 }, bad_challenge_user: { limit: 4, windowSeconds: 3600 } },
});
const { call, challenge, checkIn, member } = h;

let staffA = '';
let ownerA = '';
before(async () => {
  staffA = await h.trustedDevice(U.staffA, SLUG_A);
  ownerA = await h.trustedDevice(U.ownerA, SLUG_A);
});

const decisionsFor = async (userId: string) =>
  (await pool.query<{ n: number }>('select count(*)::int as n from public.access_decisions where user_id = $1', [userId])).rows[0]!.n;
const eventsForDesk = async (desk: string) =>
  (await pool.query<{ n: number }>('select count(*)::int as n from public.reception_events where desk_id = $1', [desk])).rows[0]!.n;

describe('AC3: replay and duplicates never create a second check-in', () => {
  test('re-scanning a used challenge (screenshot, second phone, other member) is rejected with 409 and no event', async () => {
    const m = await member(SLUG_A, U.ownerA);
    const friend = await member(SLUG_A, U.ownerA);
    const qr = await challenge(U.staffA, staffA, SLUG_A, DESK_A);
    assert.equal((await checkIn(m.userId, m.device, qr)).status, 200);
    const events = await eventsForDesk(DESK_A);
    for (const [who, device] of [[m.userId, m.device], [friend.userId, friend.device]] as const) {
      const again = await checkIn(who, device, qr);
      assert.equal(again.status, 409);
      const body = again.body as CheckInResult;
      assert.deepEqual([body.decision, body.reason, body.nextAction], ['denied', 'challenge_used', 'rescan']);
    }
    assert.equal(await eventsForDesk(DESK_A), events);
    assert.equal(await decisionsFor(m.userId), 1);
    assert.equal(await decisionsFor(friend.userId), 0);
  });

  test('a network retry with the same idempotency key returns the original decision, flagged replayed', async () => {
    const m = await member(SLUG_A, U.ownerA);
    const qr = await challenge(U.staffA, staffA, SLUG_A, DESK_A);
    const key = idemKey();
    const first = await checkIn(m.userId, m.device, qr, key);
    const retry = await checkIn(m.userId, m.device, qr, key);
    assert.deepEqual([first.status, retry.status], [200, 200]);
    assert.equal((retry.body as CheckInResult).replayed, true);
    assert.equal((retry.body as CheckInResult).decidedAt, (first.body as CheckInResult).decidedAt);
    assert.equal(await decisionsFor(m.userId), 1);
    // Reusing that key for a different challenge is refused.
    const reuse = await checkIn(m.userId, m.device, await challenge(U.staffA, staffA, SLUG_A, DESK_A), key);
    assert.deepEqual([reuse.status, (reuse.body as CheckInResult).reason], [409, 'idempotency_key_reused']);
  });

  test('concurrent presentations of one challenge produce exactly one decision', async () => {
    const members = [await member(SLUG_A, U.ownerA), await member(SLUG_A, U.ownerA), await member(SLUG_A, U.ownerA)];
    const qr = await challenge(U.staffA, staffA, SLUG_A, DESK_A);
    const before = await eventsForDesk(DESK_A);
    const results = await Promise.all([
      ...members.map((m) => checkIn(m.userId, m.device, qr)),
      checkIn(members[0]!.userId, members[0]!.device, qr),
      checkIn(members[0]!.userId, members[0]!.device, qr),
    ]);
    assert.deepEqual(results.map((r) => r.status).sort(), [200, 409, 409, 409, 409]);
    assert.equal(await eventsForDesk(DESK_A), before + 1);
  });

  test('an expired challenge is rejected (410) and a newer QR retires the older one', async () => {
    const m = await member(SLUG_A, U.ownerA);
    const stale = await challenge(U.staffA, staffA, SLUG_A, DESK_A);
    await pool.query(`update public.access_challenges set expires_at = issued_at + interval '1 millisecond' where consumed_at is null`);
    const expired = await checkIn(m.userId, m.device, stale);
    assert.deepEqual([expired.status, (expired.body as CheckInResult).reason], [410, 'challenge_expired']);

    const older = await challenge(U.staffA, staffA, SLUG_A, DESK_A);
    const newer = await challenge(U.staffA, staffA, SLUG_A, DESK_A);
    assert.equal((await checkIn(m.userId, m.device, older)).status, 410);
    assert.equal((await checkIn(m.userId, m.device, newer)).status, 200);
  });

  test('challenge TTL is short and bounded', async () => {
    const res = await call('POST', '/api/reception/challenges', { as: U.staffA, gym: SLUG_A, device: staffA, body: { desk_ref: DESK_A } });
    const body = res.body as { expires_at: string; ttl_seconds: number; qr_url: string; challenge: string };
    assert.equal(body.ttl_seconds, 30);
    const lifetime = Date.parse(body.expires_at) - Date.now();
    assert.ok(lifetime > 20_000 && lifetime <= 31_000, String(lifetime));
    assert.equal(body.qr_url, `https://app.gymplus.invalid/check-in#${body.challenge}`);
    assert.throws(() => accessHarness(pool, { challengeTtlSeconds: 600 }), /challengeTtlSeconds/);
    // Only a digest is stored.
    const leak = await pool.query('select 1 from public.access_challenges where nonce_hash = $1 or nonce_hash = $2', [body.challenge, body.challenge.slice(4)]);
    assert.equal(leak.rowCount, 0);
  });
});

describe('check-in racing QR rotation (lock order regression)', () => {
  test('deterministic interleaving: a held challenge lock plus the desk FK lock never deadlocks with rotation', async () => {
    const qr = await challenge(U.staffA, staffA, SLUG_A, DESK_A);
    const scan = await pool.connect();
    const rotation = await pool.connect();
    try {
      // T1 = check-in: holds the challenge row FOR UPDATE (as access_check_in does).
      await scan.query('begin');
      await scan.query(`set local deadlock_timeout = '50ms'`);
      await scan.query('select 1 from public.access_challenges where nonce_hash = $1 for update', [hashChallenge(qr)]);
      // T2 = tablet rotation: locks the desk, then waits for T1's challenge row.
      await rotation.query('begin');
      await rotation.query(`set local deadlock_timeout = '50ms'`);
      await rotation.query(`set local lock_timeout = '10s'`);
      await rotation.query('set local role service_role');
      const rotating = rotation
        .query('select challenge_id from private.access_issue_challenge($1, $2, $3, 30, null)', [GYM_A, DESK_A, randomBytes(32).toString('base64url')])
        .then(() => 'ok', (e: { code?: string }) => `error:${e.code}`);
      await new Promise((r) => setTimeout(r, 200));
      // T1 now takes FOR KEY SHARE on the desk, exactly what the decision/event desk FKs do.
      const scanned = await scan
        .query('select 1 from public.reception_desks where id = $1 for key share', [DESK_A])
        .then(() => 'ok', (e: { code?: string }) => `error:${e.code}`);
      await new Promise((r) => setTimeout(r, 200)); // > deadlock_timeout: detection would have fired
      await scan.query('rollback');
      assert.deepEqual([scanned, await rotating], ['ok', 'ok'], 'no 40P01 on either side');
    } finally {
      await rotation.query('rollback').catch(() => undefined);
      await scan.query('rollback').catch(() => undefined);
      scan.release();
      rotation.release();
    }
  });

  test('real endpoints: scans racing rotations produce no 40P01 and no 500 for the tablet or the member', async () => {
    const errors: unknown[] = [];
    const busy = accessHarness(pool, {
      limits: {
        check_in_user: { limit: 10_000, windowSeconds: 60 },
        bad_challenge_user: { limit: 10_000, windowSeconds: 60 },
        challenge_issue_user: { limit: 10_000, windowSeconds: 60 },
      },
    });
    const m = await member(SLUG_A, U.ownerA);
    const original = console.error;
    console.error = (...args: unknown[]) => errors.push(args);
    try {
      const seen: string[] = [];
      for (let i = 0; i < 40; i++) {
        const qr = await challenge(U.staffA, staffA, SLUG_A, DESK_A);
        const [scan, rotate] = await Promise.all([
          busy.checkIn(m.userId, m.device, qr),
          busy.call('POST', '/api/reception/challenges', { as: U.staffA, gym: SLUG_A, device: staffA, body: { desk_ref: DESK_A } }),
        ]);
        assert.equal(rotate.status, 201, `rotation ${i}: ${JSON.stringify(rotate.body)} ${errors.map((e) => String((e as unknown[])[1])).join('; ')}`);
        assert.ok(scan.status === 200 || scan.status === 410, `scan ${i}: ${scan.status} ${JSON.stringify(scan.body)}`);
        seen.push(scan.status === 200 ? 'decided' : 'rotated_first');
      }
      assert.ok(seen.includes('decided'));
    } finally {
      console.error = original;
    }
    assert.deepEqual(errors, [], 'no unexpected (500) errors');
    const deadlocks = await pool.query(`select deadlocks from pg_stat_database where datname = current_database()`);
    assert.equal(Number(deadlocks.rows[0].deadlocks), 0);
  });
});

describe('rate limiting and lockout', () => {
  test('repeated bad challenges lock the member out of check-in, audited once', async () => {
    const m = await member(SLUG_A, U.ownerA);
    for (let i = 0; i < 4; i++) assert.equal((await checkIn(m.userId, m.device, `gpc_${'Z'.repeat(42)}${i}`)).status, 400);
    const locked = await checkIn(m.userId, m.device, await challenge(U.staffA, staffA, SLUG_A, DESK_A));
    assert.equal(locked.status, 429);
    assert.ok(Number(locked.headers?.['retry-after']) > 0);
    const lockouts = (await auditFor(pool, m.userId)).filter((e) => e.action === 'rate_limit.lockout_started');
    assert.deepEqual(lockouts.map((e) => e.metadata.rule), ['bad_challenge_user']);
  });

  test('check-in attempts are limited per member', async () => {
    const tight = accessHarness(pool, { limits: { check_in_user: { limit: 2, windowSeconds: 3600 } } });
    const m = await member(SLUG_A, U.ownerA);
    for (let i = 0; i < 2; i++) await tight.checkIn(m.userId, m.device, await challenge(U.staffA, staffA, SLUG_A, DESK_A));
    const limited = await tight.checkIn(m.userId, m.device, await challenge(U.staffA, staffA, SLUG_A, DESK_A));
    assert.deepEqual([limited.status, (limited.body as { error: string }).error], [429, 'rate_limited']);
  });

  test('challenge issuance is limited per receptionist', async () => {
    const tight = accessHarness(pool, { limits: { challenge_issue_user: { limit: 1, windowSeconds: 3600 } } });
    const ok = await tight.call('POST', '/api/reception/challenges', { as: U.ownerA, gym: SLUG_A, device: ownerA, body: { desk_ref: DESK_A } });
    const limited = await tight.call('POST', '/api/reception/challenges', { as: U.ownerA, gym: SLUG_A, device: ownerA, body: { desk_ref: DESK_A } });
    assert.deepEqual([ok.status, limited.status], [201, 429]);
  });
});

describe('cross-tenant isolation', () => {
  test('a receptionist cannot mint challenges for another gym\'s desk, by ref or by switching gym', async () => {
    const otherDesk = await call('POST', '/api/reception/challenges', { as: U.staffA, gym: SLUG_A, device: staffA, body: { desk_ref: DESK_B } });
    assert.deepEqual([otherDesk.status, (otherDesk.body as { error: string }).error], [404, 'desk_not_found']);
    const inactive = await call('POST', '/api/reception/challenges', { as: U.staffA, gym: SLUG_A, device: staffA, body: { desk_ref: DESK_A_INACTIVE } });
    assert.equal(inactive.status, 404);
    const switched = await call('POST', '/api/reception/challenges', { as: U.staffA, gym: SLUG_B, device: staffA, body: { desk_ref: DESK_B } });
    assert.deepEqual([switched.status, (switched.body as { error: string }).error], [403, 'not_a_member_of_requested_gym']);
    const smuggled = await call('POST', '/api/reception/challenges', { as: U.staffA, gym: SLUG_A, device: staffA, body: { desk_ref: DESK_A, gym_id: GYM_A } });
    assert.deepEqual([smuggled.status, (smuggled.body as { error: string }).error], [400, 'unexpected_field']);
    const events = await call('GET', '/api/reception/events', { as: U.staffA, gym: SLUG_A, device: staffA, query: { desk_ref: DESK_B } });
    assert.deepEqual(events.body, { events: [] });
  });

  test('a member of both gyms whose app selected gym B cannot use gym A\'s challenge; selecting a foreign gym is refused', async () => {
    const m = await member(SLUG_A, U.ownerA);
    const tokenB = await h.rotate(U.ownerB, SLUG_B);
    assert.equal((await call('POST', '/api/join', { as: m.userId, body: { via: 'qr', token: tokenB } })).status, 201);
    const mismatch = await checkIn(m.userId, m.device, await challenge(U.staffA, staffA, SLUG_A, DESK_A), idemKey(), { gym: SLUG_B });
    assert.deepEqual([mismatch.status, (mismatch.body as CheckInResult).reason], [403, 'tenant_mismatch']);
    // Without a selector the challenge names the gym, so the same member is admitted at A.
    assert.equal((await checkIn(m.userId, m.device, await challenge(U.staffA, staffA, SLUG_A, DESK_A))).status, 200);

    const outsider = await member(SLUG_B, U.ownerB);
    const foreign = await checkIn(outsider.userId, outsider.device, await challenge(U.staffA, staffA, SLUG_A, DESK_A), idemKey(), { gym: SLUG_A });
    assert.deepEqual([foreign.status, (foreign.body as { error: string }).error], [403, 'not_a_member_of_requested_gym']);
  });
});

describe('role and device violations at the tablet', () => {
  test('a member cannot act as a receptionist (audited)', async () => {
    const m = await member(SLUG_A, U.ownerA);
    for (const [method, path, body] of [
      ['POST', '/api/reception/challenges', { desk_ref: DESK_A }], ['GET', '/api/reception/events', undefined], ['GET', '/api/reception/desks', undefined],
    ] as const) {
      const res = await call(method, path, { as: m.userId, device: m.device, body });
      assert.deepEqual([res.status, (res.body as { error: string }).error], [403, 'forbidden_role'], path);
    }
    const denied = (await auditFor(pool, m.userId)).filter((e) => e.action === 'access.reception_denied');
    assert.equal(denied.length, 3);
    assert.ok(denied.every((e) => e.reason === 'forbidden_role' && e.gym_id === GYM_A));
  });

  test('staff without a trusted device cannot mint challenges', async () => {
    const none = await call('POST', '/api/reception/challenges', { as: U.adminA, gym: SLUG_A, body: { desk_ref: DESK_A } });
    assert.deepEqual(none.body, { error: 'device_not_trusted', device: { state: 'denied', reason: 'no_device_presented' } });
    const wrong = await call('POST', '/api/reception/challenges', { as: U.staffA, gym: SLUG_A, device: newDeviceSecret(), body: { desk_ref: DESK_A } });
    assert.deepEqual([wrong.status, (wrong.body as { device: { reason: string } }).device.reason], [403, 'device_mismatch']);
  });

  test('only owners/admins add desks; staff may list them', async () => {
    const byStaff = await call('POST', '/api/reception/desks', { as: U.staffA, gym: SLUG_A, device: staffA, body: { label: 'Back door' } });
    assert.equal(byStaff.status, 403);
    const byOwner = await call('POST', '/api/reception/desks', { as: U.ownerA, gym: SLUG_A, device: ownerA, body: { label: 'Back door' } });
    assert.equal(byOwner.status, 201);
    const list = await call('GET', '/api/reception/desks', { as: U.staffA, gym: SLUG_A, device: staffA });
    assert.deepEqual((list.body as { desks: { label: string }[] }).desks.map((d) => d.label).sort(), ['Back door', 'Front desk', 'Old side door']);
  });

  test('unauthenticated and malformed requests fail closed', async () => {
    for (const [method, path] of [['POST', '/api/access/check-in'], ['POST', '/api/reception/challenges'], ['GET', '/api/me/pass'], ['GET', '/api/reception/events']] as const) {
      assert.deepEqual([(await call(method, path)).status], [401], path);
    }
    const m = await member(SLUG_A, U.ownerA);
    const extra = await call('POST', '/api/access/check-in', { as: m.userId, device: m.device, body: { challenge: 'x', idempotency_key: idemKey(), membership_id: GYM_A } });
    assert.deepEqual([extra.status, (extra.body as { error: string }).error], [400, 'unexpected_field']);
    const badKey = await call('POST', '/api/access/check-in', { as: m.userId, device: m.device, body: { challenge: 'x', idempotency_key: 'short' } });
    assert.equal(badKey.status, 400);
  });
});
