// W3 event contract: validation, deterministic gym-bound idempotency keys and
// the order-independent fold (ordering / conflict rules).
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { describe, test } from 'node:test';
import {
  canonicalJson,
  computeIdempotencyKey,
  foldWorkoutLog,
  mergeEvents,
  validateWorkoutEvent,
  verifyIdempotencyKey,
  type WorkoutEvent,
  type WorkoutEventBody,
  type WorkoutEventData,
} from '../../src/domain/workouts.ts';

const T0 = Date.parse('2026-12-11T06:00:00.000Z');
const session = randomUUID();
let seq = 0;
const body = (data: WorkoutEventData, minute: number, extra: Partial<WorkoutEventBody> = {}): WorkoutEventBody =>
  ({ event_id: randomUUID(), session_id: session, occurred_at: new Date(T0 + minute * 60_000).toISOString(), client_seq: ++seq, ...data, ...extra }) as WorkoutEventBody;
const keyed = async (gym: string, b: WorkoutEventBody): Promise<WorkoutEvent> => ({ ...b, idempotency_key: await computeIdempotencyKey(gym, b) }) as WorkoutEvent;

describe('event validation (strict)', () => {
  test('accepts every event type in canonical form', async () => {
    const a = body({ type: 'set_logged', data: { exercise_ref: 'opengym:push-up', reps: 12, weight_kg: 0 } }, 1);
    for (const b of [
      body({ type: 'session_started', data: { title: 'Leg day' } }, 0),
      a,
      body({ type: 'set_corrected', data: { target_event_id: a.event_id, weight_kg: 62.5 } }, 2),
      body({ type: 'set_voided', data: { target_event_id: a.event_id } }, 3),
      body({ type: 'session_finished', data: {} }, 4),
    ]) {
      const v = validateWorkoutEvent(await keyed('kira-iron-house', b), { now: T0 });
      assert.ok(v.ok, JSON.stringify(v));
    }
  });

  test('rejects tenant/identity smuggling, bad values and non-canonical timestamps', async () => {
    const good = await keyed('g', body({ type: 'set_logged', data: { exercise_ref: 'opengym:squat', reps: 5, weight_kg: 100 } }, 1));
    const field = (patch: Record<string, unknown>) => {
      const v = validateWorkoutEvent({ ...good, ...patch }, { now: T0 });
      return v.ok ? null : v.field;
    };
    assert.equal(field({ gym_id: randomUUID() }), 'gym_id');
    assert.equal(field({ membership_id: randomUUID() }), 'membership_id');
    assert.equal(field({ event_id: 'not-a-uuid' }), 'event_id');
    assert.equal(field({ idempotency_key: 'abc' }), 'idempotency_key');
    assert.equal(field({ occurred_at: '2026-12-11T06:01:00Z' }), 'occurred_at', 'must be toISOString form');
    assert.equal(field({ occurred_at: new Date(T0 + 3_600_000).toISOString() }), 'occurred_at', 'future beyond skew');
    assert.equal(field({ data: { exercise_ref: 'opengym:squat', reps: -1, weight_kg: 100 } }), 'data.reps');
    assert.equal(field({ data: { exercise_ref: 'opengym:squat', reps: 5, weight_kg: 100.123 } }), 'data.weight_kg');
    assert.equal(field({ data: { exercise_ref: 'opengym:squat', reps: 5, weight_kg: 100, media_url: 'x' } }), 'data.media_url');
    assert.equal(field({ data: { exercise_ref: 'Bad Ref!', reps: 5, weight_kg: 100 } }), 'data.exercise_ref');
    assert.equal(field({ type: 'set_voided', data: { target_event_id: good.event_id } }), 'data.target_event_id', 'no self-target');
    assert.equal(field({ type: 'set_corrected', data: { target_event_id: randomUUID() } }), 'data', 'correction must change something');
  });
});

describe('deterministic idempotency key', () => {
  test('same event -> same key; any content change -> different key; key is bound to the gym', async () => {
    const b = body({ type: 'set_logged', data: { exercise_ref: 'opengym:squat', reps: 5, weight_kg: 100 } }, 1);
    const k1 = await computeIdempotencyKey('kira-iron-house', b);
    const reordered = JSON.parse(canonicalJson({ ...b, data: { weight_kg: 100, reps: 5, exercise_ref: 'opengym:squat' } })) as WorkoutEventBody;
    assert.equal(await computeIdempotencyKey('kira-iron-house', reordered), k1, 'key order does not matter');
    assert.match(k1, /^wk1_[A-Za-z0-9_-]{43}$/);
    assert.notEqual(await computeIdempotencyKey('ntinda-strength-lab', b), k1, 'another gym never matches');
    assert.notEqual(await computeIdempotencyKey('kira-iron-house', { ...b, data: { ...b.data, reps: 6 } } as WorkoutEventBody), k1);
    assert.notEqual(await computeIdempotencyKey('kira-iron-house', { ...b, client_seq: b.client_seq + 1 }), k1);
    assert.equal(await verifyIdempotencyKey('kira-iron-house', { ...b, idempotency_key: k1 } as WorkoutEvent), true);
    assert.equal(await verifyIdempotencyKey('ntinda-strength-lab', { ...b, idempotency_key: k1 } as WorkoutEvent), false);
  });
});

describe('order-independent fold (ordering and conflicts)', () => {
  const start = body({ type: 'session_started', data: { title: 'Push' } }, 0);
  const s1 = body({ type: 'set_logged', data: { exercise_ref: 'opengym:bench', reps: 8, weight_kg: 60 } }, 1);
  const s2 = body({ type: 'set_logged', data: { exercise_ref: 'opengym:bench', reps: 8, weight_kg: 62.5 } }, 2);
  const fixA = body({ type: 'set_corrected', data: { target_event_id: s1.event_id, reps: 9 } }, 3);
  const fixB = body({ type: 'set_corrected', data: { target_event_id: s1.event_id, reps: 10, weight_kg: 61 } }, 4);
  const voidS2 = body({ type: 'set_voided', data: { target_event_id: s2.event_id } }, 5);
  const finish = body({ type: 'session_finished', data: {} }, 6);
  const all = [start, s1, s2, fixA, fixB, voidS2, finish];

  test('every permutation folds to the same log (latest correction wins, void is final)', () => {
    const expected = foldWorkoutLog(all);
    assert.equal(expected.length, 1);
    const [s] = expected;
    assert.equal(s!.title, 'Push');
    assert.equal(s!.finished_at, finish.occurred_at);
    assert.deepEqual(
      s!.sets.map((x) => [x.event_id, x.reps, x.weight_kg, x.voided, x.corrected]),
      [
        [s1.event_id, 10, 61, false, true],
        [s2.event_id, 8, 62.5, true, false],
      ],
    );
    const permute = (xs: WorkoutEventBody[]): WorkoutEventBody[][] =>
      xs.length <= 1 ? [xs] : xs.flatMap((x, i) => permute([...xs.slice(0, i), ...xs.slice(i + 1)]).map((p) => [x, ...p]));
    for (const p of permute(all)) assert.deepEqual(foldWorkoutLog(p), expected);
  });

  test('equal timestamps are ordered by client_seq, then event_id', () => {
    const t = new Date(T0).toISOString();
    const a = body({ type: 'set_logged', data: { exercise_ref: 'opengym:row', reps: 1, weight_kg: 1 } }, 0, { occurred_at: t, client_seq: 2 });
    const b = body({ type: 'set_logged', data: { exercise_ref: 'opengym:row', reps: 2, weight_kg: 1 } }, 0, { occurred_at: t, client_seq: 1 });
    assert.deepEqual(foldWorkoutLog([a, b])[0]!.sets.map((x) => x.reps), [2, 1]);
  });

  test('retries and server copies never duplicate a set; the first (server) copy wins', () => {
    const local = [s1, s1, { ...s1 }, s2];
    const merged = mergeEvents([s1], local);
    assert.deepEqual(merged.map((e) => e.event_id), [s1.event_id, s2.event_id]);
    assert.equal(foldWorkoutLog(mergeEvents(all, all, all))[0]!.sets.length, 2);
  });

  test('corrections aimed at another session or at a non-set are ignored', () => {
    const other = body({ type: 'set_corrected', data: { target_event_id: s1.event_id, reps: 99 } }, 7, { session_id: randomUUID() });
    const atStart = body({ type: 'set_voided', data: { target_event_id: start.event_id } }, 7);
    const log = foldWorkoutLog([start, s1, other, atStart]);
    const pushSession = log.find((x) => x.session_id === session)!;
    assert.equal(pushSession.sets[0]!.reps, 8);
    assert.equal(pushSession.sets[0]!.voided, false);
  });

  test('a correction that arrives before its target applies once the target arrives (multi-device merge)', () => {
    assert.deepEqual(foldWorkoutLog([fixB]), [], 'a dangling correction shows nothing');
    assert.equal(foldWorkoutLog([fixB, s1])[0]!.sets[0]!.reps, 10);
  });
});
