// SERVER-ONLY. W5 structured observability: one JSON line per event, in-process
// counters and histograms for the pilot success measures, and redacted failure
// diagnostics.
//
// Privacy rules, enforced here and not left to callers:
//   * every event has a fixed field allowlist; any other field is dropped;
//   * values are primitives; strings are scrubbed (UUIDs, emails, phone numbers,
//     JWTs, bearer credentials, Gymplus tokens/challenges/keys and long
//     base64url secrets are replaced) and truncated;
//   * routes are recorded as the matched route template ("POST /api/join"),
//     never the raw path, query string, headers or body; unmatched paths are
//     recorded as "unmatched", so a scanner cannot inflate label cardinality;
//   * metric labels come from small closed vocabularies (status, decision,
//     reason codes), never from user input or identifiers.
//
// Usage (production wiring):
//   const obs = createObservability();                       // JSON lines on stdout
//   const api = instrumentApi(combineApis(onboarding, workouts, access), obs);
//   createOnboardingApi({ ..., onUnexpectedError: obs.unexpectedError('onboarding') });
//   http.createServer(instrumentStream(access.streamHandler(feed), obs, { route: RECEPTION_STREAM_ROUTE }))
//   GET /metrics (internal network only) -> obs.renderPrometheus()
import { AsyncLocalStorage } from 'node:async_hooks';
import { randomBytes } from 'node:crypto';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { redactText } from '../domain/redaction.ts';
import type { ApiRequest, ApiResponse } from './onboarding/api.ts';

export type LogLevel = 'info' | 'warn' | 'error';
type Primitive = string | number | boolean | null;
export type LogRecord = { ts: string; level: LogLevel; event: string } & Record<string, Primitive>;

/** Allowed fields per event. Anything else is dropped before the record is written. */
export const EVENT_FIELDS = {
  'http.request': ['request_id', 'surface', 'route', 'status', 'duration_ms', 'error'],
  'onboarding.join': ['request_id', 'via', 'outcome', 'status'],
  'device.register': ['request_id', 'outcome', 'status'],
  'device.switch': ['request_id', 'method', 'outcome', 'status'],
  'device.verify': ['request_id', 'state', 'status'],
  'access.challenge_issued': ['request_id', 'status', 'outcome'],
  'access.check_in': ['request_id', 'decision', 'reason', 'replayed', 'status', 'duration_ms'],
  'workout.sync': ['request_id', 'status', 'events', 'accepted', 'duplicate', 'rejected', 'rejected_reasons', 'outcome'],
  'server.error': ['request_id', 'surface', 'error_class', 'pg_code', 'constraint', 'message', 'origin'],
  'ops.job': ['job', 'outcome', 'duration_ms', 'detail'],
} as const satisfies Record<string, readonly string[]>;
export type EventName = keyof typeof EVENT_FIELDS;

const MAX_STRING = 120;
const SCRUBBERS: [RegExp, string][] = [
  [/eyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+/g, '[jwt]'],
  [/\b(gpj|gpc|wk1)_[A-Za-z0-9_-]{8,}/g, '[token]'],
  [/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi, '[id]'],
  [/[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g, '[email]'],
  [/\+\d[\d\s-]{6,16}\d/g, '[phone]'],
  [/\b0\d{9}\b/g, '[phone]'],
  [/[A-Za-z0-9_-]{32,}/g, '[secret]'],
];

/** Replaces identifiers, contact data and credentials in free text. Idempotent. */
export function scrub(text: string): string {
  let out = redactText(text);
  for (const [re, replacement] of SCRUBBERS) out = out.replace(re, replacement);
  return out.length > MAX_STRING ? `${out.slice(0, MAX_STRING)}…` : out;
}

function clean(value: unknown): Primitive | undefined {
  if (value === null) return null;
  if (typeof value === 'number') return Number.isFinite(value) ? Math.round(value * 1000) / 1000 : undefined;
  if (typeof value === 'boolean') return value;
  if (typeof value === 'string') return scrub(value);
  return undefined; // objects, arrays, functions: never logged
}

// ---------------------------------------------------------------------------
// Metrics
// ---------------------------------------------------------------------------
const DURATION_BUCKETS_MS = [5, 10, 25, 50, 100, 250, 500, 1000, 2500, 5000];
const LABEL_VALUE = /^[A-Za-z0-9_ /.-]{1,80}$/;

type Labels = Record<string, string>;
const keyOf = (name: string, labels: Labels) =>
  `${name}{${Object.keys(labels).sort().map((k) => `${k}="${labels[k]}"`).join(',')}}`;

function safeLabels(labels: Labels): Labels {
  const out: Labels = {};
  for (const [k, v] of Object.entries(labels)) out[k] = LABEL_VALUE.test(v) ? v : 'other';
  return out;
}

export class MetricsRegistry {
  readonly #counters = new Map<string, { name: string; labels: Labels; value: number }>();
  readonly #histograms = new Map<string, { name: string; labels: Labels; buckets: number[]; sum: number; count: number }>();

  inc(name: string, labels: Labels = {}, by = 1): void {
    const l = safeLabels(labels);
    const key = keyOf(name, l);
    const entry = this.#counters.get(key) ?? { name, labels: l, value: 0 };
    entry.value += by;
    this.#counters.set(key, entry);
  }

  observe(name: string, value: number, labels: Labels = {}): void {
    if (!Number.isFinite(value) || value < 0) return;
    const l = safeLabels(labels);
    const key = keyOf(name, l);
    const entry = this.#histograms.get(key) ?? { name, labels: l, buckets: DURATION_BUCKETS_MS.map(() => 0), sum: 0, count: 0 };
    DURATION_BUCKETS_MS.forEach((le, i) => {
      if (value <= le) entry.buckets[i]! += 1;
    });
    entry.sum += value;
    entry.count += 1;
    this.#histograms.set(key, entry);
  }

  /** Sum of a counter across label sets matching `filter`. */
  total(name: string, filter: Labels = {}): number {
    let sum = 0;
    for (const c of this.#counters.values()) {
      if (c.name === name && Object.entries(filter).every(([k, v]) => c.labels[k] === v)) sum += c.value;
    }
    return sum;
  }

  snapshot(): { counters: { name: string; labels: Labels; value: number }[]; histograms: { name: string; labels: Labels; count: number; sum: number }[] } {
    return {
      counters: [...this.#counters.values()].map((c) => ({ ...c, labels: { ...c.labels } })),
      histograms: [...this.#histograms.values()].map(({ name, labels, count, sum }) => ({ name, labels: { ...labels }, count, sum })),
    };
  }

  /** Prometheus text exposition (serve on an internal-only endpoint). */
  renderPrometheus(): string {
    const lines: string[] = [];
    const fmt = (labels: Labels, extra: Labels = {}) => {
      const all = { ...labels, ...extra };
      const parts = Object.keys(all).sort().map((k) => `${k}="${all[k]}"`);
      return parts.length ? `{${parts.join(',')}}` : '';
    };
    const counterNames = new Set([...this.#counters.values()].map((c) => c.name));
    for (const name of [...counterNames].sort()) {
      lines.push(`# TYPE ${name} counter`);
      for (const c of this.#counters.values()) if (c.name === name) lines.push(`${name}${fmt(c.labels)} ${c.value}`);
    }
    const histNames = new Set([...this.#histograms.values()].map((h) => h.name));
    for (const name of [...histNames].sort()) {
      lines.push(`# TYPE ${name} histogram`);
      for (const h of this.#histograms.values()) {
        if (h.name !== name) continue;
        DURATION_BUCKETS_MS.forEach((le, i) => lines.push(`${name}_bucket${fmt(h.labels, { le: String(le) })} ${h.buckets[i]}`));
        lines.push(`${name}_bucket${fmt(h.labels, { le: '+Inf' })} ${h.count}`);
        lines.push(`${name}_sum${fmt(h.labels)} ${h.sum}`);
        lines.push(`${name}_count${fmt(h.labels)} ${h.count}`);
      }
    }
    return `${lines.join('\n')}\n`;
  }
}

// ---------------------------------------------------------------------------
// Failure diagnostics
// ---------------------------------------------------------------------------
export interface Diagnostic {
  error_class: string;
  pg_code: string | null;
  constraint: string | null;
  message: string;
  origin: string | null;
}

/**
 * Turns an unexpected error into a support-safe summary. Never includes the
 * pg `detail` / `where` / query parameters (they carry row values), headers,
 * bodies or the full stack; only the error class, SQLSTATE, constraint name,
 * a scrubbed message and the first in-repo stack frame.
 */
export function diagnose(error: unknown): Diagnostic {
  const e = (error ?? {}) as { name?: unknown; code?: unknown; constraint?: unknown; message?: unknown; stack?: unknown };
  const name = typeof e.name === 'string' && /^[A-Za-z][A-Za-z0-9_]{0,60}$/.test(e.name) ? e.name : 'Error';
  const code = typeof e.code === 'string' && /^[0-9A-Z]{5}$/.test(e.code) ? e.code : null;
  const constraint = typeof e.constraint === 'string' && /^[a-z0-9_]{1,63}$/.test(e.constraint) ? e.constraint : null;
  const message = typeof e.message === 'string' ? scrub(e.message) : 'non-error value thrown';
  let origin: string | null = null;
  if (typeof e.stack === 'string') {
    const frame = /(src\/[A-Za-z0-9_/.-]+\.ts):(\d+)/.exec(e.stack);
    if (frame) origin = `${frame[1]}:${frame[2]}`;
  }
  return { error_class: name, pg_code: code, constraint, message, origin };
}

// ---------------------------------------------------------------------------
// Observability facade
// ---------------------------------------------------------------------------
export interface ObservabilityOptions {
  /** Receives each finished record. Default: one JSON line on stdout. */
  sink?: (record: LogRecord) => void;
  now?: () => number;
}

export interface Observability {
  emit(event: EventName, fields: Record<string, unknown>, level?: LogLevel): void;
  readonly metrics: MetricsRegistry;
  /** Pass as `onUnexpectedError` to an API: logs a redacted diagnostic tied to the current request id. */
  unexpectedError(surface: string): (error: unknown) => void;
  /** Request id of the request currently being handled by instrumentApi, if any. */
  currentRequestId(): string | null;
  renderPrometheus(): string;
  /** Derived pilot ratios from the in-process counters (since process start). */
  pilotSummary(): PilotSummary;
}

export interface PilotSummary {
  onboarding: { joined: number; already_member: number; denied: number };
  check_ins: { granted: number; denied: number; rejected: number; denial_rate: number | null };
  workout_sync: { accepted: number; duplicate: number; rejected: number; duplicate_rate: number | null; failure_rate: number | null; failed_requests: number };
}

const requestContext = new AsyncLocalStorage<{ requestId: string }>();

export function createObservability(options: ObservabilityOptions = {}): Observability {
  const sink = options.sink ?? ((record: LogRecord) => process.stdout.write(`${JSON.stringify(record)}\n`));
  const now = options.now ?? Date.now;
  const metrics = new MetricsRegistry();

  const emit = (event: EventName, fields: Record<string, unknown>, level: LogLevel = 'info') => {
    const record: LogRecord = { ts: new Date(now()).toISOString(), level, event };
    for (const key of EVENT_FIELDS[event] as readonly string[]) {
      const value = clean(fields[key]);
      if (value !== undefined) record[key] = value;
    }
    try {
      sink(record);
    } catch {
      // Logging must never break a request.
    }
  };

  const ratio = (num: number, den: number) => (den === 0 ? null : Math.round((num / den) * 10_000) / 10_000);

  return {
    emit,
    metrics,
    currentRequestId: () => requestContext.getStore()?.requestId ?? null,
    unexpectedError: (surface) => (error) => {
      metrics.inc('gymplus_server_errors_total', { surface });
      emit('server.error', { request_id: requestContext.getStore()?.requestId ?? null, surface, ...diagnose(error) }, 'error');
    },
    renderPrometheus: () => metrics.renderPrometheus(),
    pilotSummary: () => {
      const t = (name: string, filter: Labels = {}) => metrics.total(name, filter);
      const granted = t('gymplus_check_ins_total', { decision: 'granted' });
      const denied = t('gymplus_check_ins_total', { decision: 'denied' });
      const accepted = t('gymplus_workout_sync_events_total', { status: 'accepted' });
      const duplicate = t('gymplus_workout_sync_events_total', { status: 'duplicate' });
      const rejected = t('gymplus_workout_sync_events_total', { status: 'rejected' });
      const all = accepted + duplicate + rejected;
      return {
        onboarding: {
          joined: t('gymplus_onboarding_joins_total', { outcome: 'joined' }) + t('gymplus_onboarding_joins_total', { outcome: 'invitation_accepted' }),
          already_member: t('gymplus_onboarding_joins_total', { outcome: 'already_member' }),
          denied: t('gymplus_onboarding_joins_total') - t('gymplus_onboarding_joins_total', { outcome: 'joined' })
            - t('gymplus_onboarding_joins_total', { outcome: 'invitation_accepted' }) - t('gymplus_onboarding_joins_total', { outcome: 'already_member' }),
        },
        check_ins: { granted, denied, rejected: t('gymplus_check_in_rejections_total'), denial_rate: ratio(denied, granted + denied) },
        workout_sync: {
          accepted, duplicate, rejected,
          duplicate_rate: ratio(duplicate, all),
          failure_rate: ratio(rejected, all),
          failed_requests: t('gymplus_workout_sync_requests_total') - t('gymplus_workout_sync_requests_total', { status: '200' }),
        },
      };
    },
  };
}

// ---------------------------------------------------------------------------
// API instrumentation
// ---------------------------------------------------------------------------
const CODE = /^[a-z][a-z0-9_]{0,60}$/;
const code = (v: unknown): string | null => (typeof v === 'string' && CODE.test(v) ? v : null);

/**
 * Wraps a mounted API (combineApis / mountApis result). Adds `x-request-id` to
 * every response (and `request_id` to 500 bodies, for support), records one
 * `http.request` event per call and the domain events behind the pilot
 * measures. Reads only the route, the status and closed-vocabulary fields of
 * the response; never headers, query strings or request bodies (except the
 * join `via` enum).
 */
export function instrumentApi(
  api: (req: ApiRequest) => Promise<ApiResponse>,
  obs: Observability,
  options: { surface?: string; requestId?: () => string; now?: () => number } = {},
): (req: ApiRequest) => Promise<ApiResponse> {
  const surface = options.surface ?? 'api';
  const newId = options.requestId ?? (() => randomBytes(8).toString('hex'));
  const clock = options.now ?? (() => performance.now());

  return async (req) => {
    const requestId = newId();
    const started = clock();
    const res = await requestContext.run({ requestId }, () => api(req));
    const durationMs = clock() - started;
    const body = (res.body ?? null) as Record<string, unknown> | null;
    const unmatched = res.status === 404 && body?.error === 'not_found';
    const route = unmatched ? 'unmatched' : `${req.method.toUpperCase()} ${req.path}`;
    const status = String(res.status);
    const error = res.status >= 400 ? code(body?.error) : null;

    obs.metrics.inc('gymplus_http_requests_total', { route, status });
    obs.metrics.observe('gymplus_http_request_duration_ms', durationMs, { route });
    obs.emit('http.request', { request_id: requestId, surface, route, status: res.status, duration_ms: durationMs, error },
      res.status >= 500 ? 'error' : 'info');

    if (!unmatched) recordDomainEvent(obs, route, req, res, body, requestId, durationMs);

    const headers = { ...res.headers, 'x-request-id': requestId };
    if (res.status >= 500 && body && typeof body === 'object' && !Array.isArray(body)) {
      return { ...res, headers, body: { ...body, request_id: requestId } };
    }
    return { ...res, headers };
  };
}

/**
 * Wraps a node:http handler (the W4 reception SSE stream) with the same
 * contract as instrumentApi: an `x-request-id` header on every response and
 * one `http.request` event once the authorization decision is written (the
 * stream itself can stay open for an hour, so its duration is time-to-decision).
 * `route` is the one route template the handler serves; any other path is
 * recorded as "unmatched".
 */
export function instrumentStream(
  handler: (req: IncomingMessage, res: ServerResponse) => Promise<void> | void,
  obs: Observability,
  options: { route: string; surface?: string; requestId?: () => string; now?: () => number },
): (req: IncomingMessage, res: ServerResponse) => Promise<void> {
  const surface = options.surface ?? 'stream';
  const newId = options.requestId ?? (() => randomBytes(8).toString('hex'));
  const clock = options.now ?? (() => performance.now());
  const [routeMethod, routePath] = options.route.split(' ');

  return async (req, res) => {
    const requestId = newId();
    const started = clock();
    const path = new URL(req.url ?? '/', 'http://localhost').pathname;
    const matched = req.method?.toUpperCase() === routeMethod && path === routePath;
    const route = matched ? options.route : 'unmatched';
    let emitted = false;
    const record = (status: number, error: string | null) => {
      if (emitted) return;
      emitted = true;
      const durationMs = clock() - started;
      obs.metrics.inc('gymplus_http_requests_total', { route, status: String(status) });
      obs.metrics.observe('gymplus_http_request_duration_ms', durationMs, { route });
      obs.emit('http.request', { request_id: requestId, surface, route, status, duration_ms: durationMs, error }, status >= 500 ? 'error' : 'info');
    };
    res.setHeader('x-request-id', requestId);
    const end = res.end.bind(res) as (...args: unknown[]) => ServerResponse;
    (res as { end: (...args: unknown[]) => ServerResponse }).end = (...args: unknown[]) => {
      if (res.statusCode >= 400 && !emitted) {
        let error: string | null;
        try {
          error = code((JSON.parse(String(args[0] ?? '{}')) as { error?: unknown }).error);
        } catch {
          error = null;
        }
        record(res.statusCode, error);
      }
      return end(...args);
    };
    try {
      await requestContext.run({ requestId }, () => handler(req, res));
    } catch (error) {
      obs.unexpectedError(surface)(error);
      if (!res.headersSent) {
        res.writeHead(500, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
        res.end(JSON.stringify({ error: 'internal_error', request_id: requestId }));
      }
    }
    if (res.headersSent) record(res.statusCode, null);
  };
}

function recordDomainEvent(
  obs: Observability, route: string, req: ApiRequest, res: ApiResponse, body: Record<string, unknown> | null, requestId: string, durationMs: number,
): void {
  const { metrics, emit } = obs;
  switch (route) {
    case 'POST /api/join': {
      const reqBody = (req.body ?? {}) as { via?: unknown };
      const via = reqBody.via === 'qr' || reqBody.via === 'directory' ? reqBody.via : 'invalid';
      const outcome = res.status < 300 ? code(body?.outcome) ?? 'unknown' : code(body?.error) ?? 'error';
      metrics.inc('gymplus_onboarding_joins_total', { via, outcome });
      emit('onboarding.join', { request_id: requestId, via, outcome, status: res.status });
      return;
    }
    case 'POST /api/me/devices': {
      const outcome = res.status < 300 ? code(body?.outcome) ?? 'unknown' : code(body?.error) ?? 'error';
      metrics.inc('gymplus_device_registrations_total', { outcome });
      emit('device.register', { request_id: requestId, outcome, status: res.status });
      return;
    }
    case 'POST /api/me/devices/verify': {
      const device = (body?.device ?? null) as { state?: unknown } | null;
      const state = code(device?.state) ?? code(body?.error) ?? 'error';
      metrics.inc('gymplus_device_verifications_total', { state });
      emit('device.verify', { request_id: requestId, state, status: res.status });
      return;
    }
    case 'POST /api/me/devices/approve-replacement':
    case 'POST /api/staff/devices/recover': {
      const method = route.endsWith('recover') ? 'staff_recovery' : 'self_service';
      const outcome = res.status < 300 ? code(body?.outcome) ?? 'unknown' : code(body?.error) ?? 'error';
      metrics.inc('gymplus_device_switches_total', { method, outcome });
      emit('device.switch', { request_id: requestId, method, outcome, status: res.status });
      return;
    }
    case 'POST /api/reception/challenges': {
      const outcome = res.status < 300 ? 'issued' : code(body?.error) ?? 'error';
      metrics.inc('gymplus_challenges_total', { outcome });
      emit('access.challenge_issued', { request_id: requestId, status: res.status, outcome });
      return;
    }
    case 'POST /api/access/check-in': {
      const decision = body?.decision === 'granted' || body?.decision === 'denied' ? body.decision : null;
      const reason = code(body?.reason) ?? (decision === 'granted' ? 'none' : code(body?.error) ?? 'error');
      const replayed = body?.replayed === true;
      // 200/403 carry a recorded decision; 4xx challenge rejections and 429/5xx do not.
      if (decision && (res.status === 200 || res.status === 403)) {
        if (!replayed) metrics.inc('gymplus_check_ins_total', { decision, reason });
        else metrics.inc('gymplus_check_in_replays_total', { decision });
        metrics.observe('gymplus_check_in_duration_ms', durationMs, { decision });
      } else {
        metrics.inc('gymplus_check_in_rejections_total', { reason });
      }
      emit('access.check_in', { request_id: requestId, decision, reason, replayed, status: res.status, duration_ms: durationMs },
        res.status >= 500 ? 'error' : 'info');
      return;
    }
    case 'POST /api/me/workouts/events': {
      metrics.inc('gymplus_workout_sync_requests_total', { status: String(res.status) });
      const results = Array.isArray(body?.results) ? (body!.results as { status?: unknown; reason?: unknown }[]) : [];
      const counts = { accepted: 0, duplicate: 0, rejected: 0 };
      const reasons = new Set<string>();
      for (const r of results) {
        if (r.status === 'accepted' || r.status === 'duplicate' || r.status === 'rejected') counts[r.status] += 1;
        if (r.status === 'rejected') reasons.add(code(r.reason) ?? 'unknown');
      }
      for (const [status, n] of Object.entries(counts)) if (n > 0) metrics.inc('gymplus_workout_sync_events_total', { status }, n);
      for (const reason of reasons) metrics.inc('gymplus_workout_sync_rejections_total', { reason });
      emit('workout.sync', {
        request_id: requestId, status: res.status, events: results.length, ...counts,
        rejected_reasons: reasons.size ? [...reasons].sort().join(',') : null,
        outcome: res.status === 200 ? 'ok' : code(body?.error) ?? 'error',
      }, res.status >= 500 ? 'error' : 'info');
      return;
    }
    default:
      return;
  }
}
