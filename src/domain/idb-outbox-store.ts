// W3 durable OutboxStore for the member PWA, backed by IndexedDB (client-safe).
//
// Durability contract relied on by WorkoutOutbox:
//  * putMany writes all entries in ONE readwrite transaction and resolves only
//    once that transaction has completed (`durability: 'strict'` where the
//    browser supports it), so a record()/flush step is either fully on disk or
//    not at all, and survives a reload, tab close or crash;
//  * nextSeq is a persistent counter incremented inside its own transaction,
//    so client_seq stays strictly increasing across reloads;
//  * one database per signed-in user (`userKey`): a second account on the same
//    phone never sees, or pushes, another account's pending workouts.
//
// The PWA should also call navigator.storage.persist() once, so the browser
// does not evict the outbox under storage pressure.
import type { OutboxEntry, OutboxStore } from './workout-outbox.ts';

const DB_PREFIX = 'gymplus-workout-outbox-v1:';
const ENTRIES = 'entries';
const META = 'meta';
const SEQ_KEY = 'client_seq';

export interface IdbOutboxStoreOptions {
  /**
   * Stable, non-secret key for the signed-in user (e.g. a hash of the Neon Auth
   * user id). Required so that outboxes of different accounts never mix.
   */
  userKey: string;
  /** Defaults to globalThis.indexedDB (tests inject fake-indexeddb). */
  factory?: IDBFactory;
}

const USER_KEY = /^[A-Za-z0-9_-]{8,128}$/;

function request<T>(req: IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error ?? new Error('IndexedDB request failed'));
  });
}

function done(tx: IDBTransaction): Promise<void> {
  return new Promise((resolve, reject) => {
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error ?? new Error('IndexedDB transaction failed'));
    tx.onabort = () => reject(tx.error ?? new Error('IndexedDB transaction aborted'));
  });
}

export class IdbOutboxStore implements OutboxStore {
  readonly #db: IDBDatabase;

  private constructor(db: IDBDatabase) {
    this.#db = db;
  }

  static async open(options: IdbOutboxStoreOptions): Promise<IdbOutboxStore> {
    if (!USER_KEY.test(options.userKey)) throw new Error('userKey must be 8-128 base64url characters');
    const factory = options.factory ?? globalThis.indexedDB;
    if (!factory) throw new Error('IndexedDB is not available in this runtime');
    const open = factory.open(DB_PREFIX + options.userKey, 1);
    open.onupgradeneeded = () => {
      const db = open.result;
      if (!db.objectStoreNames.contains(ENTRIES)) db.createObjectStore(ENTRIES);
      if (!db.objectStoreNames.contains(META)) db.createObjectStore(META);
    };
    const db = await request(open);
    // Another tab upgrading the schema: close so it is not blocked; this instance then fails loudly.
    db.onversionchange = () => db.close();
    return new IdbOutboxStore(db);
  }

  #tx(stores: string[], mode: IDBTransactionMode): IDBTransaction {
    return this.#db.transaction(stores, mode, { durability: 'strict' });
  }

  async all(): Promise<OutboxEntry[]> {
    const tx = this.#tx([ENTRIES], 'readonly');
    const rows = await request(tx.objectStore(ENTRIES).getAll() as IDBRequest<OutboxEntry[]>);
    await done(tx);
    return rows;
  }

  async get(eventId: string): Promise<OutboxEntry | undefined> {
    const tx = this.#tx([ENTRIES], 'readonly');
    const row = await request(tx.objectStore(ENTRIES).get(eventId) as IDBRequest<OutboxEntry | undefined>);
    await done(tx);
    return row;
  }

  async putMany(entries: OutboxEntry[]): Promise<void> {
    if (entries.length === 0) return;
    const tx = this.#tx([ENTRIES], 'readwrite');
    const finished = done(tx);
    const store = tx.objectStore(ENTRIES);
    try {
      for (const e of entries) store.put(e, e.event.event_id);
    } catch (error) {
      // e.g. DataCloneError: abort so none of the batch is written.
      tx.abort();
      await finished.catch(() => undefined);
      throw error;
    }
    await finished;
  }

  async delete(eventId: string): Promise<void> {
    const tx = this.#tx([ENTRIES], 'readwrite');
    tx.objectStore(ENTRIES).delete(eventId);
    await done(tx);
  }

  async nextSeq(): Promise<number> {
    const tx = this.#tx([META], 'readwrite');
    const finished = done(tx);
    const store = tx.objectStore(META);
    const current = (await request(store.get(SEQ_KEY) as IDBRequest<number | undefined>)) ?? 0;
    const next = current + 1;
    store.put(next, SEQ_KEY);
    await finished;
    return next;
  }

  close(): void {
    this.#db.close();
  }
}
