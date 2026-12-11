// W3 durable IndexedDB OutboxStore: entries and the sequence counter survive a
// reload; accounts on the same phone are isolated; writes are atomic; the
// outbox's offline / crash / retry semantics hold on the real store.
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { describe, test } from 'node:test';
import { IDBFactory } from 'fake-indexeddb';
import { IdbOutboxStore } from '../../src/domain/idb-outbox-store.ts';
import { entryView, WorkoutOutbox, type OutboxEntry, type SyncTransport } from '../../src/domain/workout-outbox.ts';
import type { EventResult, WorkoutEvent } from '../../src/domain/workouts.ts';

const GYM = 'kira-iron-house';
const USER_A = 'user-a-0123456789';
const USER_B = 'user-b-0123456789';
const set = (reps: number) => ({ type: 'set_logged' as const, data: { exercise_ref: 'opengym:squat', reps, weight_kg: 80 } });

/** Each test gets its own browser profile; opening the store again simulates a page reload. */
const profile = () => {
  const factory = new IDBFactory();
  return (userKey = USER_A) => IdbOutboxStore.open({ userKey, factory });
};

function acceptingServer() {
  const stored = new Map<string, number>();
  const transport: SyncTransport = {
    async push(_gym, events: WorkoutEvent[]) {
      const results = events.map((e): EventResult => {
        const prior = stored.get(e.event_id);
        if (prior) return { event_id: e.event_id, status: 'duplicate', member_seq: prior };
        stored.set(e.event_id, stored.size + 1);
        return { event_id: e.event_id, status: 'accepted', member_seq: stored.size };
      });
      return { ok: true, results };
    },
  };
  return { stored, transport };
}

describe('IndexedDB outbox store', () => {
  test('events logged offline survive a reload, with the sequence counter continuing', async () => {
    const open = profile();
    const first = await open();
    const box = new WorkoutOutbox(first);
    const session = randomUUID();
    const a = await box.record(GYM, session, set(5));
    const b = await box.record(GYM, session, set(6));
    await box.flush({ push: async () => Promise.reject(new TypeError('Failed to fetch')) });
    first.close();

    const reopened = await open();
    const after = new WorkoutOutbox(reopened);
    const entries = await after.entries();
    assert.deepEqual(entries.map((e) => e.event), [a, b], 'byte-identical events after reload');
    assert.ok(entries.every((e) => entryView(e).badge === 'pending'));
    const c = await after.record(GYM, session, set(7));
    assert.equal(c.client_seq, b.client_seq + 1, 'client_seq keeps increasing across reloads');
    reopened.close();
  });

  test('a crash mid-sync (entries left syncing) resends after reload and settles once', async () => {
    const open = profile();
    const store = await open();
    const box = new WorkoutOutbox(store);
    const e = await box.record(GYM, randomUUID(), set(8));
    const server = acceptingServer();
    await server.transport.push(GYM, [e]); // the server got it, the response was lost
    await store.putMany([{ ...(await store.get(e.event_id))!, state: 'syncing' }]);
    store.close();

    const reopened = await open();
    await new WorkoutOutbox(reopened).flush(server.transport);
    const entry = (await reopened.get(e.event_id))!;
    assert.deepEqual([entry.state, entry.member_seq], ['synced', 1]);
    assert.equal(server.stored.size, 1);
    reopened.close();
  });

  test('failed entries persist until the member discards them; retry resends the same event', async () => {
    const open = profile();
    const store = await open();
    const box = new WorkoutOutbox(store);
    const e = await box.record(GYM, randomUUID(), set(1));
    await box.flush({ push: async () => ({ ok: true, results: [{ event_id: e.event_id, status: 'rejected', code: 'invalid_target' }] }) });
    store.close();

    const reopened = await open();
    const box2 = new WorkoutOutbox(reopened);
    assert.equal((await box2.entries())[0]!.state, 'failed');
    assert.equal(await box2.retry(e.event_id), 1);
    const server = acceptingServer();
    await box2.flush(server.transport);
    assert.equal((await reopened.get(e.event_id))!.state, 'synced');
    assert.equal(await box2.discard(e.event_id), false, 'synced entries are not discardable');
    reopened.close();
  });

  test('two accounts on the same phone never see each other’s outbox', async () => {
    const open = profile();
    const a = await open(USER_A);
    const b = await open(USER_B);
    await new WorkoutOutbox(a).record(GYM, randomUUID(), set(1));
    assert.deepEqual(await b.all(), []);
    assert.equal(await b.nextSeq(), 1);
    a.close();
    b.close();
    await assert.rejects(open('short'), /userKey/);
  });

  test('putMany is atomic: an entry that cannot be stored writes nothing', async () => {
    const open = profile();
    const store = await open();
    const box = new WorkoutOutbox(store);
    const ok = await box.record(GYM, randomUUID(), set(1));
    const existing = (await store.get(ok.event_id))!;
    const poisoned = { ...existing, event: { ...existing.event, event_id: randomUUID() }, bad: () => 1 } as unknown as OutboxEntry;
    await assert.rejects(store.putMany([{ ...existing, state: 'synced' }, poisoned]));
    const after = await store.all();
    assert.equal(after.length, 1);
    assert.equal(after[0]!.state, 'pending', 'the first write of the failed batch was rolled back');
    store.close();
  });
});
