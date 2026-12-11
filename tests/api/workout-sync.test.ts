// W3 workout sync end to end: offline outbox -> sync API -> PostgreSQL.
// AC1 browse + log offline, AC2 at-most-once + tenant isolation, AC3 duplicate
// retries shown as synced, AC4 failures recoverable and never silently lost.
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { describe, test } from 'node:test';
import { toNodeHandler } from '../../src/server/onboarding/node-http.ts';
import { combineApis, WORKOUT_MAX_BODY_BYTES } from '../../src/server/workouts/api.ts';
import { createOpenGymCatalogProvider } from '../../src/server/workouts/opengym-adapter.ts';
import { createFetchTransport, entryView, MemoryOutboxStore, WorkoutOutbox } from '../../src/domain/workout-outbox.ts';
import {
  computeIdempotencyKey,
  foldWorkoutLog,
  mergeEvents,
  type EventResult,
  type PullResponse,
  type WorkoutEvent,
  type WorkoutEventBody,
} from '../../src/domain/workouts.ts';
import type { CatalogResponse } from '../../src/domain/exercise-catalog.ts';
import { M, U } from '../helpers/db.ts';
import { auditFor, freshDatabase, harness, mintJwt, SLUG_A, SLUG_B, UUID_RE } from '../helpers/onboarding.ts';
import { storedEvents, workoutHarness } from '../helpers/workouts.ts';

const pool = await freshDatabase();
const { call, push, transportFor } = workoutHarness(pool);

const set = (reps: number, weight = 60) => ({ type: 'set_logged' as const, data: { exercise_ref: 'opengym:barbell-back-squat', reps, weight_kg: weight } });
type Results = { results: EventResult[] };

async function eventFor(gym: string, partial: Omit<WorkoutEventBody, 'event_id' | 'occurred_at' | 'client_seq'> & Partial<WorkoutEventBody>): Promise<WorkoutEvent> {
  const body = { event_id: randomUUID(), occurred_at: new Date().toISOString(), client_seq: 1, ...partial } as WorkoutEventBody;
  return { ...body, idempotency_key: await computeIdempotencyKey(gym, body) } as WorkoutEvent;
}

describe('AC1: browse approved exercise content, log offline, sync on reconnect', () => {
  test('members get the catalogue with an ETag for offline caching; outsiders do not', async () => {
    const res = await call('GET', '/api/workouts/exercises', { as: U.memberA });
    assert.equal(res.status, 200);
    const catalog = res.body as CatalogResponse;
    assert.ok(catalog.exercises.length > 0);
    assert.ok(catalog.exercises.every((e) => e.media.kind === 'placeholder'));
    assert.equal(res.headers?.etag, `"${catalog.version}"`);
    const again = await call('GET', '/api/workouts/exercises', { as: U.memberA, headers: { 'if-none-match': `"${catalog.version}"` } });
    assert.equal(again.status, 304);
    assert.equal((await call('GET', '/api/workouts/exercises', { as: U.outsider })).status, 403);
    assert.equal((await call('GET', '/api/workouts/exercises', {})).status, 401);
  });

  test('a fork that is not on the pinned commit yields 503, never unpinned content', async () => {
    const pinned = workoutHarness(pool, {
      catalog: createOpenGymCatalogProvider({
        baseUrl: 'http://fork.invalid',
        fetch: (async () => new Response(JSON.stringify({ upstream_commit: 'deadbeef'.repeat(5), source_url: 'https://x.invalid', source_commit: 'a'.repeat(40) }))) as never,
      }),
    });
    const res = await pinned.call('GET', '/api/workouts/exercises', { as: U.memberA });
    assert.deepEqual([res.status, res.body], [503, { error: 'catalog_unavailable' }]);
  });

  test('a session logged with no network is kept locally, then synced exactly once after reconnect', async () => {
    const box = new WorkoutOutbox(new MemoryOutboxStore());
    const session = randomUUID();
    await box.record(SLUG_A, session, { type: 'session_started', data: { title: 'Legs' } });
    for (const reps of [8, 8, 6]) await box.record(SLUG_A, session, set(reps));
    await box.record(SLUG_A, session, { type: 'session_finished', data: {} });

    const offline = await box.flush({ push: async () => Promise.reject(new TypeError('Failed to fetch')) });
    assert.equal(offline.stopped, 'network');
    assert.ok((await box.entries()).every((e) => entryView(e).badge === 'pending'));
    assert.equal((await storedEvents(pool, M.memberA)).length, 0);

    await box.retry(); // the "online" event / Sync now
    const report = await box.flush(transportFor(U.memberA));
    assert.deepEqual([report.synced, report.failed], [5, 0]);
    const rows = await storedEvents(pool, M.memberA);
    assert.equal(rows.length, 5);
    assert.deepEqual(rows.map((r) => Number(r.member_seq)), [1, 2, 3, 4, 5], 'gap-free, in logging order');
    assert.ok((await box.entries()).every((e) => entryView(e).badge === 'synced'));

    const pulled = (await call('GET', '/api/me/workouts/events', { as: U.memberA, gym: SLUG_A })).body as PullResponse;
    const log = foldWorkoutLog(mergeEvents(pulled.events, (await box.entries()).map((e) => e.event)));
    const legs = log.find((s) => s.session_id === session)!;
    assert.deepEqual(legs.sets.map((s) => s.reps), [8, 8, 6]);
    assert.ok(legs.finished_at);
  });
});

describe('AC3: duplicate retries are idempotent and shown as synced', () => {
  test('lost response: the server commits, the phone retries, the retry is a duplicate and the entry shows synced', async () => {
    const box = new WorkoutOutbox(new MemoryOutboxStore(), { baseDelayMs: 1 });
    const session = randomUUID();
    const events = [await box.record(SLUG_A, session, set(5)), await box.record(SLUG_A, session, set(5))];
    let lose = true;
    const before = (await storedEvents(pool, M.memberA)).length;
    await box.flush(transportFor(U.memberA, { loseResponse: () => lose }));
    assert.equal((await storedEvents(pool, M.memberA)).length, before + 2, 'stored on the first attempt');
    assert.ok((await box.entries()).every((e) => e.state === 'pending'));

    lose = false;
    await new Promise((r) => setTimeout(r, 5));
    await box.flush(transportFor(U.memberA));
    assert.equal((await storedEvents(pool, M.memberA)).length, before + 2, 'no duplicate rows');
    assert.ok((await box.entries()).every((e) => e.state === 'synced'));

    const replay = (await push(U.memberA, SLUG_A, events)).body as Results;
    assert.deepEqual(replay.results.map((r) => r.status), ['duplicate', 'duplicate']);
    const seqs = (await box.entries()).map((e) => e.member_seq);
    assert.deepEqual(replay.results.map((r) => (r as { member_seq: number }).member_seq), seqs, 'duplicate returns the original receipt');
  });

  test('concurrent replays of the same batch (two tabs, double tap) store each event once', async () => {
    const session = randomUUID();
    const batch = await Promise.all([1, 2, 3].map((n) => eventFor(SLUG_A, { session_id: session, client_seq: n, ...set(n) })));
    const before = (await storedEvents(pool, M.memberA)).length;
    const responses = await Promise.all(Array.from({ length: 6 }, () => push(U.memberA, SLUG_A, batch)));
    assert.ok(responses.every((r) => r.status === 200));
    const statuses = responses.flatMap((r) => (r.body as Results).results.map((x) => x.status));
    assert.equal(statuses.filter((s) => s === 'accepted').length, 3);
    assert.equal(statuses.filter((s) => s === 'duplicate').length, 15);
    assert.equal((await storedEvents(pool, M.memberA)).length, before + 3);
    const seqsPerResponse = responses.map((r) => (r.body as Results).results.map((x) => (x as { member_seq: number }).member_seq));
    for (const s of seqsPerResponse) assert.deepEqual(s, seqsPerResponse[0], 'every replay reports the same receipts');
  });
});

describe('AC2: tenant isolation', () => {
  test('a gym-A event replayed to gym B (by another member, or by the same person who is also in gym B) is rejected', async () => {
    const event = await eventFor(SLUG_A, { session_id: randomUUID(), ...set(3) });
    const byB = (await push(U.memberB, SLUG_B, [event])).body as Results;
    assert.deepEqual(byB.results, [{ event_id: event.event_id, status: 'rejected', code: 'idempotency_key_mismatch' }]);
    const byMulti = (await push(U.multi, SLUG_B, [event])).body as Results; // member in A, trainer in B
    assert.equal(byMulti.results[0]!.status, 'rejected');
    assert.equal((await storedEvents(pool, M.memberB)).length, 0);
  });

  test('the gym selector cannot reach a gym the caller does not belong to; denials are audited', async () => {
    const event = await eventFor(SLUG_B, { session_id: randomUUID(), ...set(3) });
    const res = await push(U.memberA, SLUG_B, [event]);
    assert.deepEqual([res.status, res.body], [403, { error: 'not_a_member_of_requested_gym' }]);
    assert.ok((await auditFor(pool, U.memberA)).some((a) => a.action === 'tenant.access_denied'));
    const ended = await push(U.dual, SLUG_B, [event]); // dual's gym-B membership has ended
    assert.equal(ended.status, 403);
    assert.equal((await push(U.multi, '', [event])).status, 409, 'multi-gym callers must select a gym');
  });

  test('tenant or identity fields in the body are refused, not honoured', async () => {
    const event = await eventFor(SLUG_A, { session_id: randomUUID(), ...set(3) });
    for (const field of ['gym_id', 'membership_id', 'user_id']) {
      const res = await call('POST', '/api/me/workouts/events', { as: U.memberA, gym: SLUG_A, body: { events: [event], [field]: randomUUID() } });
      assert.deepEqual([res.status, (res.body as { error: string }).error], [400, 'unexpected_field']);
      const perEvent = (await push(U.memberA, SLUG_A, [{ ...event, [field]: randomUUID() }])).body as Results;
      assert.deepEqual(perEvent.results[0], { event_id: event.event_id, status: 'rejected', code: 'invalid_event', field });
    }
  });

  test('the same client event id in two gyms is two independent events; pulls never cross tenants', async () => {
    const shared = randomUUID();
    const a = await eventFor(SLUG_A, { event_id: shared, session_id: randomUUID(), ...set(1) });
    const b = await eventFor(SLUG_B, { event_id: shared, session_id: randomUUID(), ...set(2) });
    assert.equal(((await push(U.memberA, SLUG_A, [a])).body as Results).results[0]!.status, 'accepted');
    assert.equal(((await push(U.memberB, SLUG_B, [b])).body as Results).results[0]!.status, 'accepted');

    const pullB = (await call('GET', '/api/me/workouts/events', { as: U.memberB, gym: SLUG_B })).body as PullResponse;
    assert.deepEqual(pullB.events.map((e) => [e.event_id, (e.data as { reps: number }).reps]), [[shared, 2]]);
    const pullA = (await call('GET', '/api/me/workouts/events', { as: U.memberA, gym: SLUG_A })).body as PullResponse;
    assert.ok(pullA.events.every((e) => e.idempotency_key !== b.idempotency_key));
    assert.doesNotMatch(JSON.stringify(pullB).replace(new RegExp(shared, 'g'), '').replace(/"(event_id|session_id|target_event_id)":"[^"]+"/g, ''), UUID_RE, 'no internal ids');

    // A trainer in gym B selecting gym B only sees their own (empty) log through the member endpoint.
    const trainer = (await call('GET', '/api/me/workouts/events', { as: U.multi, gym: SLUG_B })).body as PullResponse;
    assert.deepEqual(trainer.events, []);
  });
});

describe('ordering and conflicts', () => {
  test('re-using an event id with different content is rejected and audited; the original is untouched', async () => {
    const session = randomUUID();
    const original = await eventFor(SLUG_A, { session_id: session, ...set(10, 100) });
    await push(U.multi, SLUG_A, [original]);
    const tampered = await eventFor(SLUG_A, { ...original, ...set(1, 100) });
    const res = (await push(U.multi, SLUG_A, [tampered])).body as Results;
    assert.deepEqual(res.results, [{ event_id: original.event_id, status: 'rejected', code: 'event_id_conflict' }]);
    const altered = { ...original, data: { ...original.data, reps: 11 } };
    assert.equal(((await push(U.multi, SLUG_A, [altered])).body as Results).results[0]!.status === 'rejected', true);
    assert.ok((await auditFor(pool, U.multi)).some((a) => a.action === 'workout.event_conflict' && a.result === 'denied'));
    const pulled = (await call('GET', '/api/me/workouts/events', { as: U.multi, gym: SLUG_A })).body as PullResponse;
    assert.equal((pulled.events.find((e) => e.event_id === original.event_id)!.data as { reps: number }).reps, 10);
  });

  test('corrections/voids: wrong-kind targets are rejected, unknown targets are accepted and merge later', async () => {
    const session = randomUUID();
    const start = await eventFor(SLUG_A, { session_id: session, client_seq: 1, type: 'session_started', data: {} });
    const setEv = await eventFor(SLUG_A, { session_id: session, client_seq: 2, ...set(5) });
    const voidStart = await eventFor(SLUG_A, { session_id: session, client_seq: 3, type: 'set_voided', data: { target_event_id: start.event_id } });
    const otherSession = await eventFor(SLUG_A, { session_id: randomUUID(), client_seq: 4, type: 'set_corrected', data: { target_event_id: setEv.event_id, reps: 6 } });
    // Logged on another phone; its target has not been synced yet.
    const early = await eventFor(SLUG_A, { session_id: session, client_seq: 5, type: 'set_corrected', data: { target_event_id: randomUUID(), reps: 1 } });
    const res = (await push(U.expiredA, SLUG_A, [start, setEv, voidStart, otherSession, early])).body as Results;
    assert.deepEqual(
      res.results.map((r) => (r.status === 'rejected' ? r.code : r.status)),
      ['accepted', 'accepted', 'invalid_target', 'invalid_target', 'accepted'],
    );
  });

  test('logging is member data: a lapsed subscription does not block sync, but subscription state is untouched by it', async () => {
    const before = await pool.query(`select status, expires_on from public.subscriptions where membership_id = $1`, [M.expiredA]);
    const ev = await eventFor(SLUG_A, { session_id: randomUUID(), ...set(5) });
    assert.equal(((await push(U.expiredA, SLUG_A, [ev])).body as Results).results[0]!.status, 'accepted');
    const after = await pool.query(`select status, expires_on from public.subscriptions where membership_id = $1`, [M.expiredA]);
    assert.deepEqual(after.rows, before.rows);
  });

  test('pull pages by an opaque per-member cursor and rejects malformed cursors', async () => {
    const first = (await call('GET', '/api/me/workouts/events', { as: U.memberA, gym: SLUG_A, query: { limit: '2' } })).body as PullResponse;
    assert.equal(first.events.length, 2);
    assert.equal(first.has_more, true);
    const next = (await call('GET', '/api/me/workouts/events', { as: U.memberA, gym: SLUG_A, query: { after: first.cursor, limit: '2' } })).body as PullResponse;
    assert.ok(next.events[0]!.member_seq > first.events[1]!.member_seq);
    for (const after of ['12', 'ws1.-1', 'ws1.abc']) {
      assert.equal((await call('GET', '/api/me/workouts/events', { as: U.memberA, gym: SLUG_A, query: { after } })).status, 400);
    }
  });
});

describe('AC4: failed syncs remain recoverable', () => {
  test('membership suspended while offline: entries fail visibly, nothing is stored, Retry succeeds after reinstatement', async () => {
    const { call: onboardingCall } = harness(pool);
    assert.equal((await onboardingCall('GET', '/api/me/gym', { as: U.dual, gym: SLUG_A })).status, 200);
    const box = new WorkoutOutbox(new MemoryOutboxStore());
    const session = randomUUID();
    await box.record(SLUG_A, session, set(4));
    await box.record(SLUG_A, session, set(4));
    await pool.query(`update public.gym_memberships set status = 'suspended' where id = $1`, [M.dualA]);

    const report = await box.flush(transportFor(U.dual));
    assert.equal(report.stopped, 'membership_inactive');
    let entries = await box.entries();
    assert.equal(entries.length, 2, 'nothing disappears');
    assert.ok(entries.every((e) => entryView(e).badge === 'failed' && entryView(e).can_retry));
    assert.equal((await storedEvents(pool, M.dualA)).length, 0);

    await pool.query(`update public.gym_memberships set status = 'active' where id = $1`, [M.dualA]);
    assert.equal(await box.retry(), 2);
    await box.flush(transportFor(U.dual));
    entries = await box.entries();
    assert.ok(entries.every((e) => e.state === 'synced'));
    assert.equal((await storedEvents(pool, M.dualA)).length, 2);
  });

  test('rate limiting backs off with Retry-After and the entries stay pending', async () => {
    const limited = workoutHarness(pool, { limits: { workout_user: { limit: 1, windowSeconds: 600 } } });
    const box = new WorkoutOutbox(new MemoryOutboxStore());
    await box.record(SLUG_B, randomUUID(), set(1));
    await box.flush(limited.transportFor(U.adminB));
    await box.record(SLUG_B, randomUUID(), set(2));
    const report = await box.flush(limited.transportFor(U.adminB));
    assert.equal(report.stopped, 'rate_limited');
    const waiting = (await box.entries()).find((e) => e.state === 'pending')!;
    assert.ok(waiting.next_attempt_at! - Date.now() > 500_000, 'honours Retry-After');
    assert.equal(entryView(waiting).badge, 'pending');
  });

  test('a malformed event is rejected alone and stays failed in the outbox; the rest of the batch syncs', async () => {
    const box = new WorkoutOutbox(new MemoryOutboxStore());
    const session = randomUUID();
    await box.record(SLUG_B, session, set(1));
    const selfId = randomUUID();
    await box.record(SLUG_B, session, { type: 'set_voided', data: { target_event_id: selfId } }, selfId); // self-target: invalid
    const report = await box.flush(transportFor(U.ownerB));
    assert.deepEqual([report.synced, report.failed], [1, 1]);
    const failed = (await box.entries()).find((e) => e.event.event_id === selfId)!;
    assert.deepEqual([failed.state, failed.last_error, entryView(failed).badge], ['failed', 'invalid_event', 'failed']);
  });
});

describe('over real HTTP with the PWA fetch transport', () => {
  test('outbox -> fetch -> node:http -> API -> Postgres, including an offline period', async () => {
    const { api: onboarding } = harness(pool);
    const { api: workouts } = workoutHarness(pool);
    const server = createServer(toNodeHandler(combineApis(onboarding, workouts), { maxBodyBytes: WORKOUT_MAX_BODY_BYTES }));
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    try {
      const { port } = server.address() as AddressInfo;
      let online = false;
      const transport = createFetchTransport({
        baseUrl: `http://127.0.0.1:${port}`,
        getAccessToken: async () => mintJwt(U.memberB),
        fetch: (async (url: URL, init: RequestInit) => {
          if (!online) throw new TypeError('Failed to fetch');
          return fetch(url, init);
        }) as typeof fetch,
      });
      const box = new WorkoutOutbox(new MemoryOutboxStore());
      const session = randomUUID();
      for (let i = 0; i < 50; i++) await box.record(SLUG_B, session, set(i % 20, 40 + i * 0.5));
      await box.flush(transport);
      assert.ok((await box.entries()).every((e) => e.state === 'pending'));
      online = true;
      await box.retry();
      const report = await box.flush(transport);
      assert.deepEqual([report.sent, report.synced], [50, 50]);
      // The catalogue is cacheable offline: a revalidation with the ETag is an empty 304.
      const auth = { authorization: `Bearer ${mintJwt(U.memberB)}` };
      const first = await fetch(`http://127.0.0.1:${port}/api/workouts/exercises`, { headers: auth });
      assert.equal(first.status, 200);
      const etag = first.headers.get('etag')!;
      await first.arrayBuffer();
      const revalidated = await fetch(`http://127.0.0.1:${port}/api/workouts/exercises`, { headers: { ...auth, 'if-none-match': etag } });
      assert.equal(revalidated.status, 304);
      assert.equal((await revalidated.arrayBuffer()).byteLength, 0);
      // Onboarding routes still answer on the combined handler.
      const home = await fetch(`http://127.0.0.1:${port}/api/me/gym`, { headers: { authorization: `Bearer ${mintJwt(U.memberB)}` } });
      assert.equal(home.status, 200);
    } finally {
      await new Promise((r) => server.close(r));
    }
  });
});

describe('request size: a full outbox never fails just because of body limits', () => {
  async function serve(maxBodyBytes?: number) {
    const { api } = workoutHarness(pool);
    const server = createServer(toNodeHandler(api, maxBodyBytes === undefined ? {} : { maxBodyBytes }));
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    const { port } = server.address() as AddressInfo;
    return { base: `http://127.0.0.1:${port}`, close: () => new Promise((r) => server.close(r)) };
  }
  const transport = (base: string, userId: string) => createFetchTransport({ baseUrl: base, getAccessToken: async () => mintJwt(userId) });

  test('50 queued events sync through the DEFAULT 16 KiB toNodeHandler limit', async () => {
    const srv = await serve();
    try {
      const box = new WorkoutOutbox(new MemoryOutboxStore());
      const session = randomUUID();
      for (let i = 0; i < 50; i++) await box.record(SLUG_A, session, set(i % 20, 40 + i * 0.5));
      const before = (await storedEvents(pool, M.ownerA)).length;
      const report = await box.flush(transport(srv.base, U.ownerA));
      assert.deepEqual([report.synced, report.failed], [50, 0]);
      assert.equal((await storedEvents(pool, M.ownerA)).length, before + 50);
    } finally {
      await srv.close();
    }
  });

  test('an oversize body gets 413 (not 400), and the outbox splits the batch until it fits', async () => {
    const srv = await serve(4096);
    try {
      const events = await Promise.all(Array.from({ length: 30 }, (_, i) => eventFor(SLUG_A, { session_id: randomUUID(), client_seq: i + 1, ...set(i) })));
      const raw = await fetch(`${srv.base}/api/me/workouts/events`, {
        method: 'POST',
        headers: { authorization: `Bearer ${mintJwt(U.adminA)}`, 'content-type': 'application/json', 'x-gymplus-gym': SLUG_A },
        body: JSON.stringify({ events }),
      });
      assert.deepEqual([raw.status, await raw.json()], [413, { error: 'payload_too_large' }]);

      const box = new WorkoutOutbox(new MemoryOutboxStore());
      const session = randomUUID();
      for (let i = 0; i < 30; i++) await box.record(SLUG_A, session, set(i));
      const report = await box.flush(transport(srv.base, U.adminA));
      assert.deepEqual([report.synced, report.failed], [30, 0]);
      assert.ok((await box.entries()).every((e) => entryView(e).badge === 'synced'));
    } finally {
      await srv.close();
    }
  });
});

describe('active-membership-only authorization for push and pull', () => {
  test('a former member can neither push nor pull; the log is retained and served again on reactivation', async () => {
    const ev = await eventFor(SLUG_A, { session_id: randomUUID(), ...set(9) });
    assert.equal(((await push(U.staffA, SLUG_A, [ev])).body as Results).results[0]!.status, 'accepted');
    await pool.query(`update public.gym_memberships set status = 'suspended' where id = $1`, [M.staffA]);
    try {
      assert.equal((await push(U.staffA, SLUG_A, [ev])).status, 403);
      assert.equal((await call('GET', '/api/me/workouts/events', { as: U.staffA, gym: SLUG_A })).status, 403);
      assert.equal((await storedEvents(pool, M.staffA)).length, 1, 'retained, append-only');
    } finally {
      await pool.query(`update public.gym_memberships set status = 'active' where id = $1`, [M.staffA]);
    }
    const pulled = (await call('GET', '/api/me/workouts/events', { as: U.staffA, gym: SLUG_A })).body as PullResponse;
    assert.deepEqual(pulled.events.map((e) => e.event_id), [ev.event_id]);
  });
});

