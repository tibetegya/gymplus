// W4 acceptance flows over the real request handlers and a committed database:
//   AC1 a valid check-in records an audit row and reaches the receptionist in realtime
//   AC2 expired / device-mismatched access is denied with a next action and no false success
//   AC4 the receptionist receives only minimum display data
//   AC5 the live pass changes over time and is never accepted as authorization
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { after, before, describe, test } from 'node:test';
import { RECEPTION_EVENT_KEYS, type CheckInResult, type LivePass, type ReceptionEvent } from '../../src/domain/access.ts';
import { createReceptionFeed, type ReceptionFeed } from '../../src/server/access/feed.ts';
import { GYM_A, U } from '../helpers/db.ts';
import { accessHarness, DESK_A, DESK_B, idemKey } from '../helpers/access.ts';
import { followReceptionStream } from '../../src/web/reception-stream.ts';
import { freshDatabase, mintJwt, newDeviceSecret, SLUG_A, SLUG_B, UUID_RE } from '../helpers/onboarding.ts';

const pool = await freshDatabase();
let clock = new Date('2026-12-11T09:00:00.000Z');
const h = accessHarness(pool, { now: () => clock });
const { call, challenge, checkIn, member } = h;

let staffA = '';
let staffB = '';
let feed: ReceptionFeed;

/** Collects feed events for `userId` until `n` arrive or `ms` elapse. */
function collect(userId: string, gymId: string, n: number, ms = 3000, deskId: string | null = null): Promise<ReceptionEvent[]> {
  return new Promise((resolve) => {
    const got: ReceptionEvent[] = [];
    let unsubscribe = () => {};
    const timer = setTimeout(() => (unsubscribe(), resolve(got)), ms);
    unsubscribe = feed.subscribe({
      userId, gymId, deskId,
      onEvent: (e) => {
        got.push(e);
        if (got.length >= n) {
          clearTimeout(timer);
          unsubscribe();
          resolve(got);
        }
      },
    });
  });
}

const GYM_B_ID = 'bbbbbbbb-0000-4000-8000-000000000001';
const PII = /\+256|@fixture|Nakato|Achieng/;

describe('W4 access flows', () => {
  // Suite-level hooks run before freshDatabase() tears the pool down.
  before(async () => {
    staffA = await h.trustedDevice(U.staffA, SLUG_A);
    staffB = await h.trustedDevice(U.adminB, SLUG_B);
    feed = await createReceptionFeed(pool, (error) => console.error(error));
  });
  after(async () => {
    await feed.close();
  });

  describe('AC1: valid check-in', () => {
    test('is granted, audited, and reaches the gym\'s receptionist (and only them) in realtime', async () => {
      const m = await member(SLUG_A, U.ownerA);
      const tabletA = collect(U.staffA, GYM_A, 1);
      const tabletB = collect(U.adminB, GYM_B_ID, 1, 800);
      const started = Date.now();
      const res = await checkIn(m.userId, m.device, await challenge(U.staffA, staffA, SLUG_A, DESK_A));
      assert.equal(res.status, 200, JSON.stringify(res.body));
      const result = res.body as CheckInResult;
      assert.deepEqual([result.decision, result.reason, result.nextAction, result.replayed], ['granted', null, 'enter', false]);

      const [event] = await tabletA;
      assert.ok(event, 'receptionist A received no realtime event');
      assert.ok(Date.now() - started < 3000);
      assert.deepEqual(Object.keys(event).sort(), [...RECEPTION_EVENT_KEYS].sort());
      assert.deepEqual(
        [event.decision, event.reason, event.nextAction, event.memberDisplayName, event.deskRef],
        ['granted', null, 'enter', 'Grace A.', DESK_A],
      );
      assert.match(event.entitlementExpiresOn!, /^\d{4}-\d{2}-\d{2}$/);
      assert.deepEqual(await tabletB, [], 'another gym\'s receptionist must not receive the event');

      const audit = await pool.query(`select result, gym_id, target_table from public.audit_events where action = 'access.check_in' and actor_user_id = $1`, [m.userId]);
      assert.deepEqual(audit.rows, [{ result: 'success', gym_id: GYM_A, target_table: 'access_decisions' }]);

      // Catch-up read (tablet reconnect) returns the same minimal event.
      const recent = await call('GET', '/api/reception/events', { as: U.staffA, gym: SLUG_A, device: staffA, query: { desk_ref: DESK_A } });
      assert.deepEqual((recent.body as { events: ReceptionEvent[] }).events[0], event);
    });

    test('over real HTTP the tablet receives the event as Server-Sent Events; a member cannot open the stream', async () => {
      const server = createServer(h.access.streamHandler(feed));
      await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
      const { port } = server.address() as AddressInfo;
      const abort = new AbortController();
      try {
        const m = await member(SLUG_A, U.ownerA, 'active', 'Okello Moses');
        const denied = await fetch(`http://127.0.0.1:${port}/api/reception/stream`, {
          headers: { authorization: `Bearer ${mintJwt(m.userId)}`, 'x-gymplus-device': m.device },
        });
        assert.deepEqual([denied.status, await denied.json()], [403, { error: 'forbidden_role' }]);

        const stream = await fetch(`http://127.0.0.1:${port}/api/reception/stream?desk_ref=${DESK_A}`, {
          headers: { authorization: `Bearer ${mintJwt(U.staffA)}`, 'x-gymplus-gym': SLUG_A, 'x-gymplus-device': staffA },
          signal: abort.signal,
        });
        assert.equal(stream.status, 200);
        const reader = stream.body!.getReader();
        await reader.read(); // ": connected"
        const res = await checkIn(m.userId, m.device, await challenge(U.staffA, staffA, SLUG_A, DESK_A));
        assert.equal(res.status, 200);
        let text = '';
        while (!text.includes('event: access')) text += new TextDecoder().decode((await reader.read()).value);
        const data = JSON.parse(text.slice(text.indexOf('data: ') + 6).split('\n')[0]!) as ReceptionEvent;
        assert.deepEqual([data.decision, data.memberDisplayName], ['granted', 'Okello M.']);
      } finally {
        abort.abort();
        server.closeAllConnections();
        await new Promise<void>((resolve) => server.close(() => resolve()));
      }
    });
  });

  test('a tablet whose device is revoked mid-stream stops receiving events (re-checked per event and periodically)', async () => {
    const ownerDevice = await h.trustedDevice(U.ownerA, SLUG_A);
    const server = createServer(h.access.streamHandler(feed, { reauthorizeMs: 150 }));
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const { port } = server.address() as AddressInfo;
    try {
      const stream = await fetch(`http://127.0.0.1:${port}/api/reception/stream`, {
        headers: { authorization: `Bearer ${mintJwt(U.ownerA)}`, 'x-gymplus-gym': SLUG_A, 'x-gymplus-device': ownerDevice },
      });
      assert.equal(stream.status, 200);
      const reader = stream.body!.getReader();
      await reader.read();
      await pool.query(`update public.device_registrations set status = 'revoked' where membership_id = (select id from public.gym_memberships where user_id = $1 and gym_id = $2) and status = 'trusted'`, [U.ownerA, GYM_A]);
      let text = '';
      for (;;) {
        const chunk = await reader.read();
        if (chunk.done) break;
        text += new TextDecoder().decode(chunk.value);
      }
      assert.match(text, /event: revoked/);
      assert.doesNotMatch(text, /event: access/);
    } finally {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }

    // The feed itself refuses delivery when the per-event check fails.
    let revoked = false;
    const got: ReceptionEvent[] = [];
    const unsubscribe = feed.subscribe({
      userId: U.staffA, gymId: GYM_A, deskId: null,
      authorize: async () => false,
      onRevoked: () => { revoked = true; },
      onEvent: (e) => got.push(e),
    });
    const m = await member(SLUG_A, U.ownerA);
    assert.equal((await checkIn(m.userId, m.device, await challenge(U.staffA, staffA, SLUG_A, DESK_A))).status, 200);
    for (let i = 0; i < 40 && !revoked; i++) await new Promise((r) => setTimeout(r, 50));
    unsubscribe();
    assert.deepEqual([revoked, got], [true, []]);
  });

  test('desk client: token expiry mid-stream (event revoked) reconnects with a fresh token; only a 401/403 on reconnect stops the feed', async () => {
    const server = createServer(h.access.streamHandler(feed, { reauthorizeMs: 200 }));
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const { port } = server.address() as AddressInfo;
    const url = `http://127.0.0.1:${port}/api/reception/stream?desk_ref=${DESK_A}`;
    const until = async (cond: () => boolean) => {
      for (let i = 0; i < 100 && !cond(); i++) await new Promise((r) => setTimeout(r, 50));
      assert.ok(cond());
    };
    try {
      // 1. Token valid at connect (inside the verifier's 30 s skew) but expired by the first re-check.
      const tokens = [mintJwt(U.staffA, { exp: Math.floor(Date.now() / 1000) - 29 }), mintJwt(U.staffA)];
      const sent: string[] = [];
      const statuses: string[] = [];
      const events: string[] = [];
      const abort = new AbortController();
      const run = followReceptionStream({
        url, signal: abort.signal,
        headers: async () => {
          const token = tokens[Math.min(sent.length, 1)]!;
          sent.push(token);
          return { authorization: `Bearer ${token}`, 'x-gymplus-gym': SLUG_A, 'x-gymplus-device': staffA };
        },
        onEvent: (event, data) => events.push(`${event}:${data}`),
        onStatus: (s) => statuses.push(s),
      });
      await until(() => sent.length >= 2 && statuses.at(-1) === 'live');
      assert.deepEqual(statuses.slice(0, 3), ['live', 'reconnecting', 'live']);
      assert.deepEqual(sent.slice(0, 2), tokens, 'reconnected with the refreshed token');
      assert.ok(events.some((e) => e.startsWith('revoked:')), 'the server did end the first stream with revoked');

      // Still live after the reconnect: a check-in arrives.
      const m = await member(SLUG_A, U.ownerA);
      assert.equal((await checkIn(m.userId, m.device, await challenge(U.staffA, staffA, SLUG_A, DESK_A))).status, 200);
      await until(() => events.some((e) => e.startsWith('access:')));
      abort.abort();
      assert.equal(await run, 'aborted');

      // 2. Genuinely unauthorised: the device is revoked, the stream ends with revoked, and the reconnect's 403 stops the client.
      const device = await h.trustedDevice(U.adminA, SLUG_A);
      const revokedRun = followReceptionStream({
        url, signal: new AbortController().signal,
        headers: async () => ({ authorization: `Bearer ${mintJwt(U.adminA)}`, 'x-gymplus-gym': SLUG_A, 'x-gymplus-device': device }),
        onEvent: () => {},
        onStatus: () => {},
      });
      await new Promise((r) => setTimeout(r, 100));
      await pool.query(`update public.device_registrations set status = 'revoked' where membership_id = (select id from public.gym_memberships where user_id = $1 and gym_id = $2) and status = 'trusted'`, [U.adminA, GYM_A]);
      assert.equal(await revokedRun, 'unauthorized');
    } finally {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  describe('live pass and check-in share one date rule (the database\'s current_date)', () => {
    async function withPlan(expiresOffsetDays: number) {
      const m = await member(SLUG_A, U.ownerA, 'none');
      await pool.query(
        `insert into public.subscriptions (gym_id, membership_id, plan_code, status, starts_on, expires_on)
         values ($1, $2, 'monthly', $3, current_date - 30, current_date + $4::int)`,
        [GYM_A, m.membershipId, expiresOffsetDays >= 0 ? 'active' : 'expired', expiresOffsetDays],
      );
      return m;
    }
    const dbToday = async () => (await pool.query<{ d: string }>(`select to_char(current_date, 'YYYY-MM-DD') as d`)).rows[0]!.d;

    test('a plan ending today is live on the pass and at the desk, whatever the app server clock says', async () => {
      const m = await withPlan(0);
      for (const appClock of ['2031-01-01T00:30:00.000Z', '2020-06-30T23:59:00.000Z']) {
        clock = new Date(appClock);
        const { pass } = (await call('GET', '/api/me/pass', { as: m.userId, gym: SLUG_A, device: m.device })).body as { pass: LivePass };
        assert.deepEqual([pass.status, pass.entitlement.grantsAccess, pass.entitlement.evaluatedOn, pass.entitlement.expiresOn], ['ready', true, await dbToday(), await dbToday()]);
      }
      assert.equal((await checkIn(m.userId, m.device, await challenge(U.staffA, staffA, SLUG_A, DESK_A))).status, 200);
    });

    test('a plan that ended yesterday is expired on the pass and at the desk', async () => {
      const m = await withPlan(-1);
      clock = new Date('2020-01-01T00:00:00.000Z'); // an app clock that would still call it valid
      const { pass } = (await call('GET', '/api/me/pass', { as: m.userId, gym: SLUG_A, device: m.device })).body as { pass: LivePass };
      assert.deepEqual([pass.status, pass.nextAction, pass.entitlement.grantsAccess], ['action_needed', 'renew_at_reception', false]);
      const res = await checkIn(m.userId, m.device, await challenge(U.staffA, staffA, SLUG_A, DESK_A));
      assert.deepEqual([res.status, (res.body as CheckInResult).reason], [403, 'entitlement_expired']);
    });
  });

  describe('AC2: denied states carry a next action and never a success event', () => {
    test('expired membership: 403, renew_at_reception, tablet shows a denied event with renewal help', async () => {
      const m = await member(SLUG_A, U.ownerA, 'expired');
      const tablet = collect(U.staffA, GYM_A, 1);
      const res = await checkIn(m.userId, m.device, await challenge(U.staffA, staffA, SLUG_A, DESK_A));
      assert.equal(res.status, 403);
      const body = res.body as CheckInResult & { error: string };
      assert.deepEqual([body.error, body.decision, body.reason, body.nextAction], ['access_denied', 'denied', 'entitlement_expired', 'renew_at_reception']);
      assert.match(body.message, /renew/i);
      const [event] = await tablet;
      assert.deepEqual([event!.decision, event!.reason, event!.nextAction], ['denied', 'entitlement_expired', 'renew_at_reception']);
      assert.ok(event!.entitlementExpiresOn! < new Date().toISOString().slice(0, 10));
      const granted = await pool.query(`select count(*)::int as n from public.access_decisions where user_id = $1 and decision = 'granted'`, [m.userId]);
      assert.equal(granted.rows[0].n, 0);
    });

    test('device mismatch, pending device and no device are denied with device next steps', async () => {
      const m = await member(SLUG_A, U.ownerA);
      const other = newDeviceSecret();
      const mismatch = await checkIn(m.userId, other, await challenge(U.staffA, staffA, SLUG_A, DESK_A));
      assert.deepEqual([mismatch.status, (mismatch.body as CheckInResult).reason, (mismatch.body as CheckInResult).nextAction], [403, 'device_mismatch', 'approve_device']);

      await call('POST', '/api/me/devices', { as: m.userId, gym: SLUG_A, body: { device_secret: other } });
      const pending = await checkIn(m.userId, other, await challenge(U.staffA, staffA, SLUG_A, DESK_A));
      assert.equal((pending.body as CheckInResult).reason, 'device_pending_approval');

      const none = await checkIn(m.userId, undefined, await challenge(U.staffA, staffA, SLUG_A, DESK_A));
      assert.deepEqual([(none.body as CheckInResult).reason, (none.body as CheckInResult).nextAction], ['no_device_presented', 'register_device']);

      const decisions = await pool.query<{ decision: string }>('select decision from public.access_decisions where user_id = $1', [m.userId]);
      assert.deepEqual(decisions.rows.map((r) => r.decision), ['denied', 'denied', 'denied']);
      const events = await pool.query<{ decision: string }>(
        `select e.decision from public.reception_events e join public.access_decisions d on d.id = e.decision_id where d.user_id = $1`, [m.userId],
      );
      assert.ok(events.rows.every((r) => r.decision === 'denied'));
    });
  });

  describe('AC4: minimum display data', () => {
    test('tablet payloads never carry ids, phone, email, full name or device data', async () => {
      const m = await member(SLUG_A, U.ownerA);
      const issued = await call('POST', '/api/reception/challenges', { as: U.staffA, gym: SLUG_A, device: staffA, body: { desk_ref: DESK_A } });
      assert.deepEqual(Object.keys(issued.body as object).sort(), ['challenge', 'expires_at', 'qr_url', 'ttl_seconds']);
      const tablet = collect(U.staffA, GYM_A, 1);
      await checkIn(m.userId, m.device, (issued.body as { challenge: string }).challenge);
      const [event] = await tablet;
      const text = JSON.stringify(event);
      for (const secret of [m.userId, m.membershipId, m.device]) assert.ok(!text.includes(secret));
      assert.doesNotMatch(text, PII);
      // The only uuids are the event's own id and the desk the tablet already knows.
      assert.deepEqual(text.match(new RegExp(UUID_RE.source, 'gi'))!.sort(), [event!.id, DESK_A].sort());
    });

    test('another gym\'s member scanning our desk shows "not a member" with no identity at all', async () => {
      const outsider = await member(SLUG_B, U.ownerB, 'active', 'Amina Ssebagala');
      const tablet = collect(U.staffA, GYM_A, 1);
      const res = await checkIn(outsider.userId, outsider.device, await challenge(U.staffA, staffA, SLUG_A, DESK_A));
      assert.deepEqual([res.status, (res.body as CheckInResult).reason, (res.body as CheckInResult).nextAction], [403, 'tenant_mismatch', 'use_own_gym']);
      const [event] = await tablet;
      assert.deepEqual([event!.reason, event!.memberDisplayName, event!.entitlementExpiresOn], ['tenant_mismatch', null, null]);
      assert.doesNotMatch(JSON.stringify(event), /Amina|Ssebagala/);
    });
  });

  describe('AC5: live pass', () => {
    test('rotates every window, is stable within a window, and states it is not an authorization', async () => {
      const m = await member(SLUG_A, U.ownerA);
      const pass = async () => (await call('GET', '/api/me/pass', { as: m.userId, gym: SLUG_A, device: m.device })).body as { pass: LivePass; refresh_after_seconds: number };
      clock = new Date('2026-12-11T09:00:01.000Z');
      const p1 = await pass();
      clock = new Date('2026-12-11T09:00:14.000Z');
      const p2 = await pass();
      clock = new Date('2026-12-11T09:00:16.000Z');
      const p3 = await pass();
      assert.equal(p1.pass.code, p2.pass.code);
      assert.notEqual(p2.pass.code, p3.pass.code);
      assert.match(p1.pass.code, /^[A-Z2-9]{3}-[A-Z2-9]{3}$/);
      assert.deepEqual([p1.pass.authorizesEntry, p1.pass.status, p1.pass.nextAction, p1.pass.memberDisplayName, p1.pass.deviceTrusted], [false, 'ready', 'enter', 'Grace A.', true]);
      assert.equal(p1.refresh_after_seconds, 14);
      assert.equal(p3.pass.window.startsAt, '2026-12-11T09:00:15.000Z');
      assert.doesNotMatch(JSON.stringify(p1), new RegExp(UUID_RE.source, 'i'));
    });

    test('shows the next action when entry would be refused (expired, untrusted device)', async () => {
      const expired = await member(SLUG_A, U.ownerA, 'expired');
      const p = (await call('GET', '/api/me/pass', { as: expired.userId, gym: SLUG_A, device: expired.device })).body as { pass: LivePass };
      assert.deepEqual([p.pass.status, p.pass.nextAction, p.pass.entitlement.grantsAccess], ['action_needed', 'renew_at_reception', false]);
      const m = await member(SLUG_A, U.ownerA);
      const q = (await call('GET', '/api/me/pass', { as: m.userId, gym: SLUG_A, device: newDeviceSecret() })).body as { pass: LivePass };
      assert.deepEqual([q.pass.status, q.pass.nextAction, q.pass.deviceTrusted], ['action_needed', 'approve_device', false]);
    });

    test('the server never accepts a pass code (or a static gate label) in place of a live challenge', async () => {
      const m = await member(SLUG_A, U.ownerA);
      const { pass } = (await call('GET', '/api/me/pass', { as: m.userId, gym: SLUG_A, device: m.device })).body as { pass: LivePass };
      for (const scanned of [pass.code, pass.code.replace('-', ''), `https://app.gymplus.invalid/check-in#${pass.code}`, `gym:${SLUG_A}:desk:${DESK_A}`, DESK_A]) {
        const res = await checkIn(m.userId, m.device, scanned, idemKey());
        assert.equal(res.status, 400, scanned);
        assert.deepEqual([(res.body as CheckInResult).reason, (res.body as CheckInResult).decision], ['invalid_challenge', 'denied']);
      }
      const n = await pool.query('select count(*)::int as n from public.access_decisions where user_id = $1', [m.userId]);
      assert.equal(n.rows[0].n, 0);
    });
  });

  test('a receptionist on a desk-filtered subscription sees only that desk; gym B desk events stay in gym B', async () => {
    const m = await member(SLUG_B, U.ownerB, 'active', 'Peter Kato');
    const tabletA = collect(U.staffA, GYM_A, 1, 800);
    const tabletB = collect(U.adminB, GYM_B_ID, 1, 3000, DESK_B);
    const res = await checkIn(m.userId, m.device, await challenge(U.adminB, staffB, SLUG_B, DESK_B));
    assert.equal(res.status, 200);
    assert.equal((await tabletB)[0]?.memberDisplayName, 'Peter K.');
    assert.deepEqual(await tabletA, []);
  });
});
