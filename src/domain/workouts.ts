// W3 workout-log contracts shared by the member PWA (outbox) and the sync API.
// Client-safe: no secrets, no environment access, no internal ids.
//
// Model: a workout log is an append-only stream of client-generated events per
// membership. Each event carries a client-generated `event_id` (UUID) and a
// deterministic `idempotency_key` derived from the gym selector and the
// canonical event content, so a retry of the same event is always recognisable
// and a replay against another gym never matches. The read model is a pure,
// order-independent fold (`foldWorkoutLog`), so events may arrive in any order
// and from several devices and still merge to the same log.

export const WORKOUT_EVENT_TYPES = ['session_started', 'set_logged', 'set_corrected', 'set_voided', 'session_finished'] as const;
export type WorkoutEventType = (typeof WORKOUT_EVENT_TYPES)[number];

/** Exercise reference from the catalogue (e.g. `opengym:barbell-back-squat`). Opaque to the server. */
export const EXERCISE_REF_PATTERN = /^[a-z0-9][a-z0-9:._-]{0,79}$/;
const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
export const IDEMPOTENCY_KEY_PATTERN = /^wk1_[A-Za-z0-9_-]{43}$/;
/** Exactly the form Date.prototype.toISOString() produces, so the value round-trips byte-for-byte. */
const ISO_INSTANT = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;

/** Maximum events per sync request. */
export const MAX_SYNC_BATCH = 50;
/**
 * Maximum serialized event bytes the outbox puts in one request. Keeps every request well
 * under the 16 KiB default body limit of toNodeHandler (a full 50-event batch is ~17 KiB),
 * so a mis-sized server limit can never turn a whole batch into a terminal failure.
 */
export const MAX_SYNC_BATCH_BYTES = 12 * 1024;
/** Accepted clock skew for `occurred_at` in the future, and the oldest accepted event. */
export const MAX_FUTURE_SKEW_MS = 5 * 60_000;
export const MAX_EVENT_AGE_MS = 400 * 86_400_000;

export interface SetValues {
  reps: number;
  weight_kg: number;
  rpe?: number;
}

export type WorkoutEventData =
  | { type: 'session_started'; data: { title?: string } }
  | { type: 'set_logged'; data: { exercise_ref: string } & SetValues }
  | { type: 'set_corrected'; data: { target_event_id: string } & Partial<SetValues> }
  | { type: 'set_voided'; data: { target_event_id: string } }
  | { type: 'session_finished'; data: Record<string, never> };

/** Event content before the idempotency key is attached. */
export type WorkoutEventBody = {
  event_id: string;
  session_id: string;
  /** ISO-8601 UTC instant (client clock). */
  occurred_at: string;
  /** Monotonic per-device sequence; orders events logged in the same millisecond. */
  client_seq: number;
} & WorkoutEventData;

/** Wire format sent to POST /api/me/workouts/events. */
export type WorkoutEvent = WorkoutEventBody & { idempotency_key: string };

/** An event as returned by the server (pull): adds the per-member receive order. */
export type StoredWorkoutEvent = WorkoutEvent & { member_seq: number; received_at: string };

// ---------------------------------------------------------------------------
// Validation (strict: unknown fields are rejected, never ignored)
// ---------------------------------------------------------------------------

export type EventValidation = { ok: true; event: WorkoutEvent } | { ok: false; code: 'invalid_event'; field: string };

const isInt = (v: unknown, min: number, max: number) => Number.isInteger(v) && (v as number) >= min && (v as number) <= max;
const isWeight = (v: unknown) =>
  typeof v === 'number' && Number.isFinite(v) && v >= 0 && v <= 1000 && Math.abs(Math.round(v * 100) - v * 100) < 1e-6;
const isUuid = (v: unknown) => typeof v === 'string' && UUID_PATTERN.test(v);

function onlyKeys(obj: Record<string, unknown>, allowed: readonly string[]): string | null {
  for (const k of Object.keys(obj)) if (!allowed.includes(k)) return k;
  return null;
}

function validateData(type: WorkoutEventType, data: unknown): string | null {
  if (data === null || typeof data !== 'object' || Array.isArray(data)) return 'data';
  const d = data as Record<string, unknown>;
  const setChecks = (required: boolean): string | null => {
    for (const [k, ok] of [
      ['reps', (v: unknown) => isInt(v, 0, 1000)],
      ['weight_kg', isWeight],
    ] as const) {
      if (d[k] === undefined ? required : !ok(d[k])) return `data.${k}`;
    }
    if (d.rpe !== undefined && !isInt(d.rpe, 1, 10)) return 'data.rpe';
    return null;
  };
  switch (type) {
    case 'session_started': {
      const extra = onlyKeys(d, ['title']);
      if (extra) return `data.${extra}`;
      if (d.title !== undefined && !(typeof d.title === 'string' && d.title.trim().length > 0 && d.title.length <= 80)) return 'data.title';
      return null;
    }
    case 'set_logged': {
      const extra = onlyKeys(d, ['exercise_ref', 'reps', 'weight_kg', 'rpe']);
      if (extra) return `data.${extra}`;
      if (typeof d.exercise_ref !== 'string' || !EXERCISE_REF_PATTERN.test(d.exercise_ref)) return 'data.exercise_ref';
      return setChecks(true);
    }
    case 'set_corrected': {
      const extra = onlyKeys(d, ['target_event_id', 'reps', 'weight_kg', 'rpe']);
      if (extra) return `data.${extra}`;
      if (!isUuid(d.target_event_id)) return 'data.target_event_id';
      if (d.reps === undefined && d.weight_kg === undefined && d.rpe === undefined) return 'data';
      return setChecks(false);
    }
    case 'set_voided': {
      const extra = onlyKeys(d, ['target_event_id']);
      if (extra) return `data.${extra}`;
      return isUuid(d.target_event_id) ? null : 'data.target_event_id';
    }
    case 'session_finished':
      return Object.keys(d).length === 0 ? null : 'data';
  }
}

/** Validates the shape of one wire event. Does not check the idempotency key (see verifyIdempotencyKey). */
export function validateWorkoutEvent(input: unknown, options: { now?: number } = {}): EventValidation {
  const bad = (field: string): EventValidation => ({ ok: false, code: 'invalid_event', field });
  if (input === null || typeof input !== 'object' || Array.isArray(input)) return bad('event');
  const e = input as Record<string, unknown>;
  const extra = onlyKeys(e, ['event_id', 'idempotency_key', 'type', 'session_id', 'occurred_at', 'client_seq', 'data']);
  if (extra) return bad(extra.slice(0, 40));
  if (!isUuid(e.event_id)) return bad('event_id');
  if (typeof e.idempotency_key !== 'string' || !IDEMPOTENCY_KEY_PATTERN.test(e.idempotency_key)) return bad('idempotency_key');
  if (!WORKOUT_EVENT_TYPES.includes(e.type as WorkoutEventType)) return bad('type');
  if (!isUuid(e.session_id)) return bad('session_id');
  if (!isInt(e.client_seq, 0, Number.MAX_SAFE_INTEGER)) return bad('client_seq');
  if (typeof e.occurred_at !== 'string' || !ISO_INSTANT.test(e.occurred_at) || Number.isNaN(Date.parse(e.occurred_at))) return bad('occurred_at');
  if (new Date(e.occurred_at).toISOString() !== e.occurred_at) return bad('occurred_at');
  if (options.now !== undefined) {
    const t = Date.parse(e.occurred_at);
    if (t > options.now + MAX_FUTURE_SKEW_MS || t < options.now - MAX_EVENT_AGE_MS) return bad('occurred_at');
  }
  const dataError = validateData(e.type as WorkoutEventType, e.data);
  if (dataError) return bad(dataError);
  if ((e.type === 'set_corrected' || e.type === 'set_voided') && (e.data as { target_event_id: string }).target_event_id === e.event_id) {
    return bad('data.target_event_id');
  }
  return { ok: true, event: e as unknown as WorkoutEvent };
}

// ---------------------------------------------------------------------------
// Deterministic idempotency key
// ---------------------------------------------------------------------------

/** JSON with recursively sorted object keys: the same content always yields the same bytes. */
export function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
  const obj = value as Record<string, unknown>;
  return `{${Object.keys(obj)
    .filter((k) => obj[k] !== undefined)
    .sort()
    .map((k) => `${JSON.stringify(k)}:${canonicalJson(obj[k])}`)
    .join(',')}}`;
}

function base64Url(bytes: Uint8Array): string {
  let bin = '';
  for (const b of bytes) bin += String.fromCharCode(b);
  return btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

/**
 * `wk1_` + base64url(SHA-256(canonical {v, gym, event})). Binding the gym
 * selector means an event recorded for one gym can never be accepted by, or
 * collide with, another gym. Uses WebCrypto, available in browsers and Node.
 */
export async function computeIdempotencyKey(gymSlug: string, body: WorkoutEventBody): Promise<string> {
  const { event_id, session_id, occurred_at, client_seq, type, data } = body;
  const material = canonicalJson({ v: 1, gym: gymSlug, event: { event_id, session_id, occurred_at, client_seq, type, data } });
  const digest = await globalThis.crypto.subtle.digest('SHA-256', new TextEncoder().encode(material));
  return `wk1_${base64Url(new Uint8Array(digest))}`;
}

export async function verifyIdempotencyKey(gymSlug: string, event: WorkoutEvent): Promise<boolean> {
  const { idempotency_key, ...body } = event;
  return (await computeIdempotencyKey(gymSlug, body as WorkoutEventBody)) === idempotency_key;
}

// ---------------------------------------------------------------------------
// Sync API contract
// ---------------------------------------------------------------------------

/**
 * Per-event outcome of POST /api/me/workouts/events.
 *  - `accepted`: stored now.
 *  - `duplicate`: already stored with the identical idempotency key (a retry); treat as synced.
 *  - `rejected`: will never be accepted as sent; the outbox keeps it as failed for the member.
 */
export type EventResultStatus = 'accepted' | 'duplicate' | 'rejected';
export const EVENT_REJECTION_CODES = ['invalid_event', 'idempotency_key_mismatch', 'event_id_conflict', 'invalid_target'] as const;
export type EventRejectionCode = (typeof EVENT_REJECTION_CODES)[number];

export type EventResult =
  | { event_id: string; status: 'accepted' | 'duplicate'; member_seq: number }
  | { event_id: string | null; status: 'rejected'; code: EventRejectionCode; field?: string };

export interface PushResponse {
  results: EventResult[];
}

export interface PullResponse {
  events: StoredWorkoutEvent[];
  /** Opaque cursor for the next pull (`after` query parameter). */
  cursor: string;
  has_more: boolean;
}

// ---------------------------------------------------------------------------
// Read model: order-independent fold
// ---------------------------------------------------------------------------

export interface LoggedSet extends SetValues {
  event_id: string;
  exercise_ref: string;
  occurred_at: string;
  voided: boolean;
  corrected: boolean;
}

export interface WorkoutSession {
  session_id: string;
  title: string | null;
  started_at: string;
  finished_at: string | null;
  sets: LoggedSet[];
}

type Orderable = Pick<WorkoutEventBody, 'occurred_at' | 'client_seq' | 'event_id'>;

/** Total order used everywhere: client time, then device sequence, then event id (tie-break). */
export function compareEvents(a: Orderable, b: Orderable): number {
  if (a.occurred_at !== b.occurred_at) return a.occurred_at < b.occurred_at ? -1 : 1;
  if (a.client_seq !== b.client_seq) return a.client_seq - b.client_seq;
  return a.event_id < b.event_id ? -1 : a.event_id > b.event_id ? 1 : 0;
}

/**
 * Merges events from several sources (server pull, local outbox) keyed by
 * event_id. The first source wins, so pass the server copy first: a set is
 * never shown twice, whatever the number of retries.
 */
export function mergeEvents(...sources: readonly (readonly WorkoutEventBody[])[]): WorkoutEventBody[] {
  const byId = new Map<string, WorkoutEventBody>();
  for (const source of sources) for (const e of source) if (!byId.has(e.event_id)) byId.set(e.event_id, e);
  return [...byId.values()].sort(compareEvents);
}

/**
 * Folds events into sessions. Pure and commutative: any permutation of the
 * same events gives the same result.
 *  - corrections apply in event order (last one wins per field);
 *  - a void is final;
 *  - corrections/voids that target an unknown set, a non-set event or a set in
 *    another session are ignored (they may become effective when the target arrives).
 */
export function foldWorkoutLog(events: readonly WorkoutEventBody[]): WorkoutSession[] {
  const ordered = mergeEvents(events);
  const sets = new Map<string, { session: string; set: LoggedSet }>();
  const sessions = new Map<string, WorkoutSession>();
  const session = (e: WorkoutEventBody): WorkoutSession => {
    let s = sessions.get(e.session_id);
    if (!s) {
      s = { session_id: e.session_id, title: null, started_at: e.occurred_at, finished_at: null, sets: [] };
      sessions.set(e.session_id, s);
    }
    if (e.occurred_at < s.started_at) s.started_at = e.occurred_at;
    return s;
  };
  for (const e of ordered) {
    if (e.type === 'set_logged') {
      const set: LoggedSet = {
        event_id: e.event_id,
        exercise_ref: e.data.exercise_ref,
        reps: e.data.reps,
        weight_kg: e.data.weight_kg,
        ...(e.data.rpe !== undefined ? { rpe: e.data.rpe } : {}),
        occurred_at: e.occurred_at,
        voided: false,
        corrected: false,
      };
      sets.set(e.event_id, { session: e.session_id, set });
      session(e).sets.push(set);
    } else if (e.type === 'session_started') {
      const s = session(e);
      if (s.title === null && e.data.title) s.title = e.data.title;
    } else if (e.type === 'session_finished') {
      const s = session(e);
      if (s.finished_at === null || e.occurred_at > s.finished_at) s.finished_at = e.occurred_at;
    }
  }
  // Second pass so a correction/void logged before its target (by clock) still applies.
  for (const e of ordered) {
    if (e.type !== 'set_corrected' && e.type !== 'set_voided') continue;
    const target = sets.get(e.data.target_event_id);
    if (!target || target.session !== e.session_id) continue;
    if (e.type === 'set_voided') {
      target.set.voided = true;
      continue;
    }
    const { reps, weight_kg, rpe } = e.data;
    if (reps !== undefined) target.set.reps = reps;
    if (weight_kg !== undefined) target.set.weight_kg = weight_kg;
    if (rpe !== undefined) target.set.rpe = rpe;
    target.set.corrected = true;
  }
  return [...sessions.values()].sort((a, b) => (a.started_at < b.started_at ? -1 : a.started_at > b.started_at ? 1 : a.session_id < b.session_id ? -1 : 1));
}

// ---------------------------------------------------------------------------
// UX contract
// ---------------------------------------------------------------------------

/** The three states the member sees on every logged entry. */
export type SyncBadge = 'pending' | 'synced' | 'failed';

export const WORKOUT_SYNC_COPY = {
  pending: 'Saved on this phone. It will sync when you are online.',
  retrying: 'Saved on this phone. Sync failed; retrying automatically.',
  synced: 'Synced.',
  signed_out: 'Saved on this phone. Sign in again and it will sync automatically.',
  failed: {
    invalid_event: 'This entry could not be saved. Check it and log it again.',
    idempotency_key_mismatch: 'This entry was changed after it was logged. Log it again.',
    event_id_conflict: 'A different entry already uses this id. Log it again.',
    invalid_target: 'The set this change refers to was not found.',
    retry_exhausted: 'Could not reach Gymplus after several tries. Tap Retry.',
    membership_inactive: 'Your membership at this gym is not active. Ask the front desk, then tap Retry.',
  },
} as const;

export type FailureCode = keyof typeof WORKOUT_SYNC_COPY.failed;
