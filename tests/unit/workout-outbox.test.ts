// W3 offline outbox: offline logging, at-most-once reconciliation through
// retries, backoff, failure visibility and the member's retry/discard path.
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { describe, test } from 'node:test';
import {
  createFetchTransport,
  entryView,
  MemoryOutboxStore,
  WorkoutOutbox,
  type PushOutcome,
  type SyncTransport,
} from '../../src/domain/workout-outbox.ts';
import { verifyIdempotencyKey, WORKOUT_SYNC_COPY, type EventResult, type WorkoutEvent } from '../../src/domain/workouts.ts';

const GYM = 'kira-iron-house';
const set = (reps: number) => ({ type: 'set_logged' as const, data: { exercise_ref: 'opengym:squat', reps, weight_kg: 80 } });

/** Minimal server double with the real per-event semantics (stored once per event_id). */
function fakeServer() {
  const stored = new Map<string, WorkoutEvent>();
  const calls: WorkoutEvent[][] = [];
  let seq = 0;
  const handle = async (gym: string, events: WorkoutEvent[]): Promise<EventResult[]> =>
    Promise.all(
      events.map(async (e): Promise<EventResult> => {
        if (!(await verifyIdempotencyKey(gym, e))) return { event_id: e.event_id, status: 'rejected', code: 'idempotency_key_mismatch' };
        const prior = stored.get(e.event_id);
        if (prior) {
          return prior.idempotency_key === e.idempotency_key
            ? { event_id: e.event_id, status: 'duplicate', member_seq: (prior as WorkoutEvent & { seq: number }).seq }
            : { event_id: e.event_id, status: 'rejected', code: 'event_id_conflict' };
        }
        stored.set(e.event_id, { ...e, seq: ++seq } as unknown as WorkoutEvent);
        return { event_id: e.event_id, status: 'accepted', member_seq: seq };
      }),
    );
  return { stored, calls, handle };
}

function clock(start = Date.parse('2026-12-11T06:00:00.000Z')) {
  let t = start;
  return { now: () => t, advance: (ms: number) => (t += ms) };
}

describe('offline logging', () => {
  test('logging works with no network; entries are pending with a fixed event id and key', async () => {
    const box = new WorkoutOutbox(new MemoryOutboxStore());
    const offline: SyncTransport = { push: async () => Promise.reject(new TypeError('Failed to fetch')) };
    const session = randomUUID();
    const a = await box.record(GYM, session, { type: 'session_started', data: {} });
    const b = await box.record(GYM, session, set(5));
    assert.ok(await verifyIdempotencyKey(GYM, b));
    const report = await box.flush(offline);
    assert.equal(report.stopped, 'network');
    const entries = await box.entries();
    assert.deepEqual(entries.map((e) => [e.event.event_id, e.state]), [[a.event_id, 'pending'], [b.event_id, 'pending']]);
    assert.deepEqual(entries.map((e) => e.event), [a, b], 'the stored event is never rewritten');
    assert.equal(entryView(entries[0]!).badge, 'pending');
    assert.equal(entryView(entries[0]!).message, WORKOUT_SYNC_COPY.retrying);
  });
});

describe('reconnect reconciles each event at most once', () => {
  test('lost response: the server stored the batch but the phone never heard; the retry is a duplicate shown as synced', async () => {
    const server = fakeServer();
    const c = clock();
    const box = new WorkoutOutbox(new MemoryOutboxStore(), { now: c.now, random: () => 0.5 });
    const session = randomUUID();
    for (const reps of [5, 5, 3]) await box.record(GYM, session, set(reps));

    let lose = true;
    const flaky: SyncTransport = {
      async push(gym, events) {
        const results = await server.handle(gym, events);
        if (lose) throw new Error('connection reset');
        return { ok: true, results };
      },
    };
    await box.flush(flaky);
    assert.equal(server.stored.size, 3, 'server committed');
    assert.ok((await box.entries()).every((e) => e.state === 'pending' && e.attempts === 1));

    lose = false;
    c.advance(60_000);
    const report = await box.flush(flaky);
    assert.equal(report.synced, 3);
    assert.equal(server.stored.size, 3, 'no duplicate rows');
    const entries = await box.entries();
    assert.ok(entries.every((e) => e.state === 'synced' && entryView(e).badge === 'synced'));
    assert.deepEqual(entries.map((e) => e.member_seq), [1, 2, 3]);
  });

  test('a crash mid-sync (entries left "syncing") resends on next start and settles as synced once', async () => {
    const server = fakeServer();
    const store = new MemoryOutboxStore();
    const box = new WorkoutOutbox(store);
    const e = await box.record(GYM, randomUUID(), set(8));
    await server.handle(GYM, [e]);
    const [entry] = await store.all();
    await store.putMany([{ ...entry!, state: 'syncing' }]);
    const restarted = new WorkoutOutbox(store);
    await restarted.flush({ push: async (g, ev) => ({ ok: true, results: await server.handle(g, ev) }) });
    assert.equal((await store.get(e.event_id))!.state, 'synced');
    assert.equal(server.stored.size, 1);
  });

  test('concurrent flushes share one request', async () => {
    const server = fakeServer();
    let requests = 0;
    const box = new WorkoutOutbox(new MemoryOutboxStore());
    await box.record(GYM, randomUUID(), set(1));
    const t: SyncTransport = {
      async push(g, ev) {
        requests++;
        await new Promise((r) => setTimeout(r, 10));
        return { ok: true, results: await server.handle(g, ev) };
      },
    };
    const [r1, r2] = await Promise.all([box.flush(t), box.flush(t)]);
    assert.equal(requests, 1);
    assert.equal(r1, r2);
  });

  test('events are sent in logging order, per gym, in batches of at most 50', async () => {
    const box = new WorkoutOutbox(new MemoryOutboxStore());
    const sent: { gym: string; seqs: number[] }[] = [];
    for (let i = 0; i < 60; i++) await box.record(i % 2 ? GYM : 'ntinda-strength-lab', randomUUID(), set(i));
    await box.flush({
      async push(gym, events) {
        sent.push({ gym, seqs: events.map((e) => e.client_seq) });
        return { ok: true, results: events.map((e, i) => ({ event_id: e.event_id, status: 'accepted', member_seq: i + 1 })) };
      },
    });
    for (const s of sent) {
      assert.ok(s.seqs.length <= 50);
      assert.deepEqual(s.seqs, [...s.seqs].sort((a, b) => a - b));
    }
    assert.deepEqual(new Set(sent.map((s) => s.gym)), new Set([GYM, 'ntinda-strength-lab']));
    assert.equal(sent.reduce((n, s) => n + s.seqs.length, 0), 60);
  });
});

describe('retry behaviour', () => {
  test('exponential backoff with jitter, honours Retry-After, and does not resend before it is due', async () => {
    const c = clock();
    const box = new WorkoutOutbox(new MemoryOutboxStore(), { now: c.now, random: () => 1, baseDelayMs: 1000, maxDelayMs: 8000 });
    const e = await box.record(GYM, randomUUID(), set(1));
    let calls = 0;
    const down: SyncTransport = { push: async () => (calls++, { ok: false, status: 503 }) };
    const delays: number[] = [];
    for (let i = 0; i < 5; i++) {
      await box.flush(down);
      const entry = (await box.entries())[0]!;
      delays.push(entry.next_attempt_at! - c.now());
      await box.flush(down); // not due yet: no request
      c.advance(entry.next_attempt_at! - c.now());
    }
    assert.deepEqual(delays, [1000, 2000, 4000, 8000, 8000]);
    assert.equal(calls, 5);

    const limited: SyncTransport = { push: async (): Promise<PushOutcome> => ({ ok: false, status: 429, retry_after_seconds: 120 }) };
    await box.flush(limited);
    const entry = (await box.entries())[0]!;
    assert.equal(entry.next_attempt_at! - c.now(), 120_000);
    assert.equal(entry.last_error, 'rate_limited');
    assert.equal(entry.event.event_id, e.event_id);
  });

  test('after max attempts the entry becomes failed (retry_exhausted), stays visible, and Retry resends the same event', async () => {
    const c = clock();
    const server = fakeServer();
    const box = new WorkoutOutbox(new MemoryOutboxStore(), { now: c.now, maxAttempts: 3, baseDelayMs: 10 });
    const e = await box.record(GYM, randomUUID(), set(1));
    for (let i = 0; i < 3; i++) {
      await box.flush({ push: async () => ({ ok: false, status: 0 }) });
      c.advance(1_000_000);
    }
    const failed = (await box.entries())[0]!;
    assert.equal(failed.state, 'failed');
    assert.equal(entryView(failed).badge, 'failed');
    assert.equal(entryView(failed).message, WORKOUT_SYNC_COPY.failed.retry_exhausted);
    assert.ok(entryView(failed).can_retry);
    await box.flush({ push: async () => assert.fail('failed entries are not auto-sent') });

    assert.equal(await box.retry(e.event_id), 1);
    await box.flush({ push: async (g, ev) => ({ ok: true, results: await server.handle(g, ev) }) });
    assert.equal((await box.entries())[0]!.state, 'synced');
    assert.deepEqual(server.stored.get(e.event_id)?.idempotency_key, e.idempotency_key);
  });

  test('server rejections fail only that event; the rest of the batch syncs', async () => {
    const server = fakeServer();
    const box = new WorkoutOutbox(new MemoryOutboxStore());
    const good = await box.record(GYM, randomUUID(), set(1));
    const bad = await box.record(GYM, randomUUID(), set(2));
    // Another device already used this event id with different content.
    server.stored.set(bad.event_id, { ...bad, idempotency_key: `wk1_${'A'.repeat(43)}`, seq: 99 } as unknown as WorkoutEvent);
    const report = await box.flush({ push: async (g, ev) => ({ ok: true, results: await server.handle(g, ev) }) });
    assert.deepEqual([report.synced, report.failed], [1, 1]);
    const byId = new Map((await box.entries()).map((e) => [e.event.event_id, e]));
    assert.equal(byId.get(good.event_id)!.state, 'synced');
    const failed = byId.get(bad.event_id)!;
    assert.deepEqual([failed.state, failed.last_error], ['failed', 'event_id_conflict']);
    assert.equal(entryView(failed).message, WORKOUT_SYNC_COPY.failed.event_id_conflict);
  });

  test('401 and 403 stop the flush and keep every event as failed with an actionable message', async () => {
    for (const [status, code] of [[401, 'unauthenticated'], [403, 'membership_inactive']] as const) {
      const box = new WorkoutOutbox(new MemoryOutboxStore());
      await box.record(GYM, randomUUID(), set(1));
      await box.record(GYM, randomUUID(), set(2));
      const report = await box.flush({ push: async () => ({ ok: false, status }) });
      assert.equal(report.stopped, code);
      const entries = await box.entries();
      assert.equal(entries.length, 2);
      assert.ok(entries.every((e) => e.state === 'failed' && e.last_error === code));
      assert.equal(entryView(entries[0]!).message, WORKOUT_SYNC_COPY.failed[code]);
    }
  });

  test('nothing disappears implicitly: discard only removes failed entries on request; prune only old synced ones', async () => {
    const c = clock();
    const box = new WorkoutOutbox(new MemoryOutboxStore(), { now: c.now });
    const pending = await box.record(GYM, randomUUID(), set(1));
    assert.equal(await box.discard(pending.event_id), false, 'pending entries cannot be discarded');
    await box.flush({ push: async () => ({ ok: false, status: 400 }) });
    assert.equal((await box.entries())[0]!.state, 'failed');
    assert.equal(await box.discard(pending.event_id), true);

    const synced = await box.record(GYM, randomUUID(), set(2));
    await box.flush({ push: async (_g, ev) => ({ ok: true, results: ev.map((e) => ({ event_id: e.event_id, status: 'accepted' as const, member_seq: 1 })) }) });
    assert.equal(await box.pruneSynced(86_400_000), 0);
    c.advance(2 * 86_400_000);
    assert.equal(await box.pruneSynced(86_400_000), 1);
    assert.deepEqual((await box.entries()).map((e) => e.event.event_id), [], `${synced.event_id} pruned`);
  });
});

describe('fetch transport', () => {
  test('sends the gym only as the selector header and maps errors and Retry-After', async () => {
    const seen: { url: string; headers: Record<string, string>; body: unknown }[] = [];
    let reply: Response = new Response(JSON.stringify({ results: [] }), { status: 200 });
    const t = createFetchTransport({
      baseUrl: 'https://app.gymplus.invalid',
      getAccessToken: async () => 'tok',
      fetch: (async (url: URL, init: RequestInit) => {
        seen.push({ url: String(url), headers: init.headers as Record<string, string>, body: JSON.parse(String(init.body)) });
        return reply;
      }) as unknown as typeof fetch,
    });
    assert.deepEqual(await t.push(GYM, []), { ok: true, results: [] });
    assert.equal(seen[0]!.url, 'https://app.gymplus.invalid/api/me/workouts/events');
    assert.equal(seen[0]!.headers['x-gymplus-gym'], GYM);
    assert.deepEqual(Object.keys(seen[0]!.body as object), ['events']);
    reply = new Response(JSON.stringify({ error: 'rate_limited' }), { status: 429, headers: { 'retry-after': '30' } });
    assert.deepEqual(await t.push(GYM, []), { ok: false, status: 429, error: 'rate_limited', retry_after_seconds: 30 });
    const noToken = createFetchTransport({ baseUrl: 'https://x.invalid', getAccessToken: async () => null, fetch: (() => assert.fail()) as never });
    assert.deepEqual(await noToken.push(GYM, []), { ok: false, status: 401, error: 'unauthenticated' });
  });
});
