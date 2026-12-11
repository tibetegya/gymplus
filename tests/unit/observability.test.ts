// W5 observability: allowlisted structured events, scrubbing, bounded metric
// labels, request correlation and redacted failure diagnostics (issue #3 AC4).
import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import { createObservability, diagnose, EVENT_FIELDS, instrumentApi, scrub, type LogRecord } from '../../src/server/observability.ts';
import type { ApiRequest, ApiResponse } from '../../src/server/onboarding/api.ts';

const req = (method: string, path: string, body?: unknown): ApiRequest => ({
  method, path, body,
  headers: { authorization: 'Bearer eyJhbGciOiJFUzI1NiJ9.eyJzdWIiOiJ4In0.c2ln', 'x-gymplus-device': 'A'.repeat(43) },
  query: { q: 'secret-search' },
});

function setup() {
  const records: LogRecord[] = [];
  const obs = createObservability({ sink: (r) => records.push(r), now: () => Date.parse('2026-12-11T10:00:00.000Z') });
  let n = 0;
  let clock = 0;
  const wrap = (handler: (r: ApiRequest) => Promise<ApiResponse>) =>
    instrumentApi(handler, obs, { requestId: () => `${'0'.repeat(15)}${++n}`, now: () => (clock += 10) });
  return { obs, records, wrap };
}

describe('scrub', () => {
  test('removes identifiers, contact data and credentials from free text', () => {
    const text = scrub('user a0000000-0000-4000-8000-000000000004 grace@example.com +256 700 000104 0772123456 '
      + 'Bearer abc.def eyJa.eyJb.sig gpj_abcdefghijklmnop gpc_ZZZZZZZZZZ wk1_AAAAAAAAAAAA '
      + 'Ab1Cd2Ef3Gh4Ij5Kl6Mn7Op8Qr9St0UvWxYz-_');
    for (const leaked of ['a0000000', 'grace@', '700 000104', '0772123456', 'abc.def', 'eyJa', 'gpj_abc', 'gpc_ZZZ', 'wk1_AAA', 'Ab1Cd2']) {
      assert.ok(!text.includes(leaked), `${leaked} survived: ${text}`);
    }
  });

  test('truncates long text', () => {
    assert.ok(scrub('x '.repeat(500)).length <= 121);
  });
});

describe('structured events', () => {
  test('only allowlisted primitive fields are written', () => {
    const { obs, records } = setup();
    obs.emit('access.check_in', {
      request_id: 'r1', decision: 'granted', reason: 'none', status: 200,
      user_id: 'a0000000-0000-4000-8000-000000000004', phone: '+256700000104', body: { secret: 'x' }, challenge: 'gpc_live',
    });
    assert.deepEqual(records, [{ ts: '2026-12-11T10:00:00.000Z', level: 'info', event: 'access.check_in', request_id: 'r1', decision: 'granted', reason: 'none', status: 200 }]);
  });

  test('every event allowlist avoids identity and secret field names', () => {
    for (const [event, fields] of Object.entries(EVENT_FIELDS)) {
      for (const f of fields) assert.doesNotMatch(f, /user|member_id|gym_id|phone|email|name|token|secret|device_key|challenge$|ip|address/, `${event}.${f}`);
    }
  });

  test('a throwing sink never breaks the caller', () => {
    const obs = createObservability({ sink: () => { throw new Error('disk full'); } });
    assert.doesNotThrow(() => obs.emit('ops.job', { job: 'purge', outcome: 'ok' }));
  });
});

describe('instrumentApi', () => {
  test('records route template, status and duration only; never headers, query or body', async () => {
    const { records, wrap } = setup();
    const api = wrap(async () => ({ status: 200, body: { outcome: 'joined', selector: 'kira-iron-house' } }));
    const res = await api(req('POST', '/api/join', { via: 'qr', token: 'gpj_SuperSecretTokenValue123456' }));
    assert.equal(res.headers?.['x-request-id'], '0000000000000001');
    const http = records.find((r) => r.event === 'http.request')!;
    assert.deepEqual(http, { ts: http.ts, level: 'info', event: 'http.request', request_id: '0000000000000001', surface: 'api', route: 'POST /api/join', status: 200, duration_ms: 10, error: null });
    const join = records.find((r) => r.event === 'onboarding.join')!;
    assert.deepEqual([join.via, join.outcome], ['qr', 'joined']);
    const text = JSON.stringify(records);
    for (const leaked of ['gpj_', 'eyJ', 'secret-search', 'kira-iron-house', 'AAAAAAAA']) assert.ok(!text.includes(leaked), leaked);
  });

  test('unmatched paths are bucketed, so scanners cannot create unbounded labels', async () => {
    const { obs, wrap } = setup();
    const api = wrap(async () => ({ status: 404, body: { error: 'not_found' } }));
    for (const p of ['/admin', '/.env', '/api/a0000000-0000-4000-8000-000000000004']) await api(req('GET', p));
    assert.equal(obs.metrics.total('gymplus_http_requests_total', { route: 'unmatched' }), 3);
    assert.equal(obs.metrics.snapshot().counters.filter((c) => c.name === 'gymplus_http_requests_total').length, 1);
  });

  test('check-in decisions, replays and challenge rejections are counted separately', async () => {
    const { obs, wrap } = setup();
    const responses: ApiResponse[] = [
      { status: 200, body: { decision: 'granted', reason: null, replayed: false } },
      { status: 200, body: { decision: 'granted', reason: null, replayed: true } },
      { status: 403, body: { error: 'access_denied', decision: 'denied', reason: 'entitlement_expired', replayed: false } },
      { status: 410, body: { error: 'challenge_expired', decision: 'denied', reason: 'challenge_expired' } },
      { status: 429, body: { error: 'rate_limited' } },
    ];
    let i = 0;
    const api = wrap(async () => responses[i++]!);
    for (let k = 0; k < responses.length; k++) await api(req('POST', '/api/access/check-in'));
    assert.equal(obs.metrics.total('gymplus_check_ins_total', { decision: 'granted' }), 1);
    assert.equal(obs.metrics.total('gymplus_check_ins_total', { decision: 'denied', reason: 'entitlement_expired' }), 1);
    assert.equal(obs.metrics.total('gymplus_check_in_replays_total'), 1);
    assert.equal(obs.metrics.total('gymplus_check_in_rejections_total', { reason: 'challenge_expired' }), 1);
    assert.equal(obs.metrics.total('gymplus_check_in_rejections_total', { reason: 'rate_limited' }), 1);
    assert.deepEqual(obs.pilotSummary().check_ins, { granted: 1, denied: 1, rejected: 2, denial_rate: 0.5 });
  });

  test('workout sync results feed the duplicate and failure rates', async () => {
    const { obs, wrap } = setup();
    const api = wrap(async () => ({ status: 200, body: { results: [{ status: 'accepted' }, { status: 'duplicate' }, { status: 'duplicate' }, { status: 'rejected', reason: 'invalid_event' }] } }));
    await api(req('POST', '/api/me/workouts/events'));
    const failing = wrap(async () => ({ status: 503, body: { error: 'internal_error' } }));
    await failing(req('POST', '/api/me/workouts/events'));
    assert.deepEqual(obs.pilotSummary().workout_sync, { accepted: 1, duplicate: 2, rejected: 1, duplicate_rate: 0.5, failure_rate: 0.25, failed_requests: 1 });
    assert.equal(obs.metrics.total('gymplus_workout_sync_rejections_total', { reason: 'invalid_event' }), 1);
  });

  test('a 500 gets a request id in the body and a redacted diagnostic correlated to it', async () => {
    const { obs, records, wrap } = setup();
    const onUnexpected = obs.unexpectedError('access');
    const api = wrap(async () => {
      const error = Object.assign(new Error('duplicate key value violates unique constraint "gym_memberships_one_per_user"'), {
        code: '23505', constraint: 'gym_memberships_one_per_user', detail: 'Key (gym_id, user_id)=(aaaaaaaa-0000-4000-8000-000000000001, a0000000-0000-4000-8000-000000000004) already exists.',
      });
      onUnexpected(error);
      return { status: 500, body: { error: 'internal_error' } };
    });
    const res = await api(req('POST', '/api/join'));
    assert.deepEqual(res.body, { error: 'internal_error', request_id: '0000000000000001' });
    const err = records.find((r) => r.event === 'server.error')!;
    assert.equal(err.request_id, '0000000000000001');
    assert.deepEqual([err.level, err.surface, err.pg_code, err.constraint, err.error_class], ['error', 'access', '23505', 'gym_memberships_one_per_user', 'Error']);
    assert.ok(!JSON.stringify(records).includes('aaaaaaaa-0000'), 'pg detail (row values) must never be logged');
  });
});

describe('diagnose', () => {
  test('keeps class, SQLSTATE, constraint and first in-repo frame; drops detail, params and secrets', () => {
    const error = Object.assign(new Error('connect failed for postgres://svc:hunter2pass@db.internal/postgres token=eyJa.eyJb.c'), {
      code: 'ECONNREFUSED', detail: 'row (secret)', parameters: ['+256700000104'],
      stack: 'Error: x\n    at checkIn (/srv/app/src/server/access/check-in.ts:47:12)\n    at /srv/app/node_modules/pg/lib/client.js:1:1',
    });
    const d = diagnose(error);
    assert.equal(d.pg_code, null, 'non-SQLSTATE codes are not reported as pg codes');
    assert.equal(d.origin, 'src/server/access/check-in.ts:47');
    assert.ok(!JSON.stringify(d).includes('eyJa') && !JSON.stringify(d).includes('row (secret)') && !JSON.stringify(d).includes('+256'));
    assert.deepEqual(diagnose('boom'), { error_class: 'Error', pg_code: null, constraint: null, message: 'non-error value thrown', origin: null });
  });
});

describe('metrics exposition', () => {
  test('renders Prometheus text with bounded, escaped-safe labels', () => {
    const obs = createObservability({ sink: () => undefined });
    obs.metrics.inc('gymplus_check_ins_total', { decision: 'granted', reason: 'none' });
    obs.metrics.inc('gymplus_check_ins_total', { decision: 'denied', reason: 'bad"label\nvalue' });
    obs.metrics.observe('gymplus_http_request_duration_ms', 42, { route: 'POST /api/join' });
    const text = obs.renderPrometheus();
    assert.match(text, /# TYPE gymplus_check_ins_total counter/);
    assert.match(text, /gymplus_check_ins_total\{decision="denied",reason="other"\} 1/);
    assert.match(text, /gymplus_http_request_duration_ms_bucket\{le="50",route="POST \/api\/join"\} 1/);
    assert.match(text, /gymplus_http_request_duration_ms_count\{route="POST \/api\/join"\} 1/);
  });
});
