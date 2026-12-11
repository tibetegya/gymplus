// W3 offline-first workout outbox (client-safe; runs in the member PWA).
//
// Every logged event is written to durable local storage FIRST (works offline)
// with its event_id and deterministic idempotency key fixed at that moment.
// `flush()` pushes due entries in order; the server's per-event result decides
// the entry's state. Nothing is ever deleted implicitly: rejected events and
// events that exhausted their retries stay in the outbox as `failed` until the
// member taps Retry or Discard.
//
// Storage is behind `OutboxStore` (IndexedDB in the PWA, in-memory in tests).
// Transport is behind `SyncTransport` (fetch in the PWA; see createFetchTransport).
import { GYM_SLUG_PATTERN } from './onboarding.ts';
import {
  computeIdempotencyKey,
  MAX_SYNC_BATCH,
  MAX_SYNC_BATCH_BYTES,
  WORKOUT_SYNC_COPY,
  type EventResult,
  type FailureCode,
  type SyncBadge,
  type WorkoutEvent,
  type WorkoutEventBody,
  type WorkoutEventData,
} from './workouts.ts';

export type OutboxState = 'pending' | 'syncing' | 'synced' | 'failed';

export interface OutboxEntry {
  /** Gym selector (slug) the event belongs to; it is bound into the idempotency key. */
  gym: string;
  event: WorkoutEvent;
  state: OutboxState;
  attempts: number;
  /** Epoch ms before which no automatic retry happens (null = due now). */
  next_attempt_at: number | null;
  last_error: FailureCode | 'unauthenticated' | 'network' | 'server_unavailable' | 'rate_limited' | null;
  member_seq: number | null;
  synced_at: number | null;
}

export interface OutboxStore {
  all(): Promise<OutboxEntry[]>;
  get(eventId: string): Promise<OutboxEntry | undefined>;
  /** Atomically writes all given entries (one IndexedDB transaction in the PWA). */
  putMany(entries: OutboxEntry[]): Promise<void>;
  delete(eventId: string): Promise<void>;
  /** Next value of a persistent, strictly increasing per-device counter. */
  nextSeq(): Promise<number>;
}

export type PushOutcome =
  | { ok: true; results: EventResult[] }
  | { ok: false; status: number; error?: string; retry_after_seconds?: number };

export interface SyncTransport {
  push(gym: string, events: WorkoutEvent[]): Promise<PushOutcome>;
}

export interface OutboxOptions {
  now?: () => number;
  random?: () => number;
  newId?: () => string;
  /** First retry delay (ms); doubles per attempt with jitter. */
  baseDelayMs?: number;
  maxDelayMs?: number;
  /** After this many failed transport attempts an entry becomes `failed` (retry_exhausted). */
  maxAttempts?: number;
}

export interface FlushReport {
  sent: number;
  synced: number;
  failed: number;
  retrying: number;
  /** Set when the whole flush stopped (offline, auth, membership). */
  stopped: OutboxEntry['last_error'];
}

export interface EntryView {
  event_id: string;
  badge: SyncBadge;
  message: string;
  /** Retry is offered for failed entries (and as "sync now" for pending ones). */
  can_retry: boolean;
  can_discard: boolean;
  next_attempt_at: number | null;
}

export class MemoryOutboxStore implements OutboxStore {
  readonly #entries = new Map<string, OutboxEntry>();
  #seq = 0;
  async all() {
    return [...this.#entries.values()].map((e) => structuredClone(e));
  }
  async get(id: string) {
    const e = this.#entries.get(id);
    return e && structuredClone(e);
  }
  async putMany(entries: OutboxEntry[]) {
    for (const e of entries) this.#entries.set(e.event.event_id, structuredClone(e));
  }
  async delete(id: string) {
    this.#entries.delete(id);
  }
  async nextSeq() {
    return ++this.#seq;
  }
}

const order = (a: OutboxEntry, b: OutboxEntry) => a.event.client_seq - b.event.client_seq;

type Stop = { reason: NonNullable<OutboxEntry['last_error']>; global: boolean };

const encoder = new TextEncoder();
const eventBytes = (e: OutboxEntry) => encoder.encode(JSON.stringify(e.event)).length + 1;

/**
 * Splits a gym queue into request-sized batches: at most MAX_SYNC_BATCH events and
 * MAX_SYNC_BATCH_BYTES of JSON, so a full batch fits even the default 16 KiB request limit.
 */
function batches(entries: OutboxEntry[]): OutboxEntry[][] {
  const out: OutboxEntry[][] = [];
  let current: OutboxEntry[] = [];
  let bytes = 0;
  for (const e of entries) {
    const size = eventBytes(e);
    if (current.length > 0 && (current.length >= MAX_SYNC_BATCH || bytes + size > MAX_SYNC_BATCH_BYTES)) {
      out.push(current);
      current = [];
      bytes = 0;
    }
    current.push(e);
    bytes += size;
  }
  if (current.length > 0) out.push(current);
  return out;
}

export class WorkoutOutbox {
  readonly #store: OutboxStore;
  readonly #now: () => number;
  readonly #random: () => number;
  readonly #newId: () => string;
  readonly #base: number;
  readonly #max: number;
  readonly #maxAttempts: number;
  #inFlight: Promise<FlushReport> | null = null;

  constructor(store: OutboxStore, options: OutboxOptions = {}) {
    this.#store = store;
    this.#now = options.now ?? Date.now;
    this.#random = options.random ?? Math.random;
    this.#newId = options.newId ?? (() => globalThis.crypto.randomUUID());
    this.#base = options.baseDelayMs ?? 2_000;
    this.#max = options.maxDelayMs ?? 10 * 60_000;
    this.#maxAttempts = options.maxAttempts ?? 10;
  }

  /** Records an event locally (offline-safe). The returned event is final: retries resend it byte-for-byte. */
  async record(gym: string, sessionId: string, input: WorkoutEventData, eventId: string = this.#newId()): Promise<WorkoutEvent> {
    if (!GYM_SLUG_PATTERN.test(gym)) throw new Error('invalid gym selector');
    const body = {
      event_id: eventId,
      session_id: sessionId,
      occurred_at: new Date(this.#now()).toISOString(),
      client_seq: await this.#store.nextSeq(),
      ...input,
    } as WorkoutEventBody;
    const event = { ...body, idempotency_key: await computeIdempotencyKey(gym, body) } as WorkoutEvent;
    await this.#store.putMany([
      { gym, event, state: 'pending', attempts: 0, next_attempt_at: null, last_error: null, member_seq: null, synced_at: null },
    ]);
    return event;
  }

  async entries(gym?: string): Promise<OutboxEntry[]> {
    return (await this.#store.all()).filter((e) => gym === undefined || e.gym === gym).sort(order);
  }

  /**
   * Pushes every due entry. Concurrent calls share one in-flight flush, so a
   * double tap or an `online` event racing a timer never sends twice (and if
   * two tabs do, the server answers `duplicate`).
   */
  flush(transport: SyncTransport): Promise<FlushReport> {
    this.#inFlight ??= this.#flush(transport).finally(() => {
      this.#inFlight = null;
    });
    return this.#inFlight;
  }

  async #flush(transport: SyncTransport): Promise<FlushReport> {
    const report: FlushReport = { sent: 0, synced: 0, failed: 0, retrying: 0, stopped: null };
    const now = this.#now();
    // `syncing` left over from a crash/closed tab is resent: the server dedupes it.
    const due = (await this.#store.all())
      .filter((e) => e.state === 'pending' || e.state === 'syncing')
      .filter((e) => e.next_attempt_at === null || e.next_attempt_at <= now)
      .sort(order);
    const byGym = new Map<string, OutboxEntry[]>();
    for (const e of due) byGym.set(e.gym, [...(byGym.get(e.gym) ?? []), e]);

    for (const [gym, entries] of byGym) {
      for (const batch of batches(entries)) {
        const stop = await this.#send(transport, gym, batch, report);
        if (!stop) continue;
        report.stopped ??= stop.reason;
        // Account- or network-wide problems (signed out, offline, rate limited, server down)
        // stop the whole flush: every gym queue is left untouched for the next flush.
        if (stop.global) return report;
        // Gym-specific problems (membership inactive, refused request) stop only this gym.
        break;
      }
    }
    return report;
  }

  /** Sends one batch; a 413 splits it in halves so no event fails just because a batch was large. */
  async #send(transport: SyncTransport, gym: string, batch: OutboxEntry[], report: FlushReport): Promise<Stop | null> {
    await this.#store.putMany(batch.map((e) => ({ ...e, state: 'syncing' as const })));
    let outcome: PushOutcome;
    try {
      outcome = await transport.push(gym, batch.map((e) => e.event));
    } catch {
      outcome = { ok: false, status: 0, error: 'network' };
    }
    if (!outcome.ok && outcome.status === 413 && batch.length > 1) {
      const half = Math.ceil(batch.length / 2);
      for (const part of [batch.slice(0, half), batch.slice(half)]) {
        const stop = await this.#send(transport, gym, part, report);
        if (stop) return stop;
      }
      return null;
    }
    report.sent += batch.length;
    return this.#apply(batch, outcome, report);
  }

  async #apply(batch: OutboxEntry[], outcome: PushOutcome, report: FlushReport): Promise<Stop | null> {
    const now = this.#now();
    if (outcome.ok) {
      // results[i] answers events[i]; a rejected event the server could not parse may carry event_id null.
      const updated = batch.map((e, i): OutboxEntry => {
        const candidate = outcome.results[i];
        const r = candidate && (candidate.event_id === e.event.event_id || candidate.event_id === null) ? candidate : undefined;
        if (r && r.status !== 'rejected') {
          report.synced++;
          return { ...e, state: 'synced', last_error: null, next_attempt_at: null, member_seq: r.member_seq, synced_at: now };
        }
        if (r && r.status === 'rejected') {
          report.failed++;
          return { ...e, state: 'failed', last_error: r.code, next_attempt_at: null };
        }
        // No result for this event (should not happen): keep it and retry later.
        return this.#backoff(e, 'server_unavailable', null, report);
      });
      await this.#store.putMany(updated);
      return null;
    }
    // Whole request failed: nothing in the batch is known to be stored.
    if (outcome.status === 401) {
      // The session expired: not the events' fault. They stay pending (no attempt counted) and
      // sync on their own once the member signs in again.
      await this.#store.putMany(batch.map((e) => ({ ...e, state: 'pending' as const, last_error: 'unauthenticated' as const, next_attempt_at: null })));
      return { reason: 'unauthenticated', global: true };
    }
    if (outcome.status === 403) {
      await this.#store.putMany(batch.map((e) => ({ ...e, state: 'failed' as const, last_error: 'membership_inactive' as const, next_attempt_at: null })));
      report.failed += batch.length;
      return { reason: 'membership_inactive', global: false };
    }
    if (outcome.status >= 400 && outcome.status < 500 && outcome.status !== 404 && outcome.status !== 408 && outcome.status !== 429) {
      // The request itself was refused (malformed batch, single oversize event): retrying unchanged cannot help.
      await this.#store.putMany(batch.map((e) => ({ ...e, state: 'failed' as const, last_error: 'invalid_event' as const, next_attempt_at: null })));
      report.failed += batch.length;
      return { reason: 'invalid_event', global: false };
    }
    const reason = outcome.status === 0 ? 'network' : outcome.status === 429 ? 'rate_limited' : 'server_unavailable';
    const updated = batch.map((e) => this.#backoff(e, reason, outcome.retry_after_seconds ?? null, report));
    await this.#store.putMany(updated);
    return { reason, global: true };
  }

  #backoff(e: OutboxEntry, reason: 'network' | 'server_unavailable' | 'rate_limited', retryAfterSeconds: number | null, report: FlushReport): OutboxEntry {
    const attempts = e.attempts + 1;
    if (attempts >= this.#maxAttempts) {
      report.failed++;
      return { ...e, state: 'failed', attempts, last_error: 'retry_exhausted', next_attempt_at: null };
    }
    report.retrying++;
    const exp = Math.min(this.#max, this.#base * 2 ** (attempts - 1));
    const jittered = Math.round(exp * (0.5 + this.#random() / 2));
    const delay = Math.max(jittered, (retryAfterSeconds ?? 0) * 1000);
    return { ...e, state: 'pending', attempts, last_error: reason, next_attempt_at: this.#now() + delay };
  }

  /** Member-initiated retry: failed (or backing-off) entries become due now. Same event, same key. */
  async retry(eventId?: string): Promise<number> {
    const targets = (await this.#store.all()).filter(
      (e) => (eventId === undefined || e.event.event_id === eventId) && (e.state === 'failed' || (e.state === 'pending' && e.next_attempt_at !== null)),
    );
    await this.#store.putMany(targets.map((e) => ({ ...e, state: 'pending' as const, attempts: 0, next_attempt_at: null })));
    return targets.length;
  }

  /** Explicit member action only. Synced entries are kept as the local record; use pruneSynced for housekeeping. */
  async discard(eventId: string): Promise<boolean> {
    const e = await this.#store.get(eventId);
    if (!e || e.state !== 'failed') return false;
    await this.#store.delete(eventId);
    return true;
  }

  /** Removes synced entries older than `olderThanMs` (they are on the server and come back via pull). */
  async pruneSynced(olderThanMs: number): Promise<number> {
    const cutoff = this.#now() - olderThanMs;
    const old = (await this.#store.all()).filter((e) => e.state === 'synced' && (e.synced_at ?? 0) < cutoff);
    for (const e of old) await this.#store.delete(e.event.event_id);
    return old.length;
  }
}

/** What the workout screen shows for one entry. */
export function entryView(e: OutboxEntry): EntryView {
  const base = { event_id: e.event.event_id, next_attempt_at: e.next_attempt_at };
  if (e.state === 'synced') return { ...base, badge: 'synced', message: WORKOUT_SYNC_COPY.synced, can_retry: false, can_discard: false };
  if (e.state === 'failed') {
    const code = (e.last_error ?? 'retry_exhausted') as FailureCode;
    return { ...base, badge: 'failed', message: WORKOUT_SYNC_COPY.failed[code] ?? WORKOUT_SYNC_COPY.failed.retry_exhausted, can_retry: true, can_discard: true };
  }
  if (e.last_error === 'unauthenticated') {
    return { ...base, badge: 'pending', message: WORKOUT_SYNC_COPY.signed_out, can_retry: false, can_discard: false };
  }
  const retrying = e.attempts > 0;
  return { ...base, badge: 'pending', message: retrying ? WORKOUT_SYNC_COPY.retrying : WORKOUT_SYNC_COPY.pending, can_retry: retrying, can_discard: false };
}

/**
 * fetch()-based transport for the PWA. `getAccessToken` returns the current
 * Supabase access token. The gym slug goes in the selector header only.
 */
export function createFetchTransport(options: {
  baseUrl: string;
  getAccessToken: () => Promise<string | null>;
  fetch?: typeof globalThis.fetch;
}): SyncTransport {
  const doFetch = options.fetch ?? globalThis.fetch;
  return {
    async push(gym, events) {
      const token = await options.getAccessToken();
      if (!token) return { ok: false, status: 401, error: 'unauthenticated' };
      const res = await doFetch(new URL('/api/me/workouts/events', options.baseUrl), {
        method: 'POST',
        headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json', 'x-gymplus-gym': gym },
        body: JSON.stringify({ events }),
      });
      const body = (await res.json().catch(() => ({}))) as { results?: EventResult[]; error?: string; retry_after_seconds?: number };
      if (res.ok && Array.isArray(body.results)) return { ok: true, results: body.results };
      const retryAfter = Number(res.headers.get('retry-after'));
      return {
        ok: false,
        status: res.ok ? 502 : res.status,
        error: body.error,
        ...(Number.isFinite(retryAfter) && retryAfter > 0 ? { retry_after_seconds: retryAfter } : {}),
      };
    },
  };
}
