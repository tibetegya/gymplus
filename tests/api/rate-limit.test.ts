// AC3: join tokens and discovery are rate-limited (per address and per user),
// with an audited 429 and a lockout after repeated invalid tokens.
import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import { U } from '../helpers/db.ts';
import { createOnboardingApi } from '../../src/server/onboarding/api.ts';
import { hashJoinToken } from '../../src/server/onboarding/join-tokens.ts';
import { APP_ORIGIN, auditFor, createUser, freshDatabase, harness, SLUG_A } from '../helpers/onboarding.ts';

const pool = await freshDatabase();
const { api, call, rotate } = harness(pool, {
  directory_ip: { limit: 3, windowSeconds: 3600 },
  preview_ip: { limit: 4, windowSeconds: 3600 },
  join_user: { limit: 3, windowSeconds: 3600 },
  invalid_token_ip: { limit: 2, windowSeconds: 3600 },
});

const bogus = (n: number) => `gpj_${String(n).padStart(43, 'Z')}`;

describe('rate limiting', () => {
  test('directory search is limited per client address, with Retry-After', async () => {
    for (let i = 0; i < 3; i++) assert.equal((await call('GET', '/api/directory', { query: { q: 'kira' }, ip: '192.0.2.10' })).status, 200);
    const limited = await call('GET', '/api/directory', { query: { q: 'kira' }, ip: '192.0.2.10' });
    assert.equal(limited.status, 429);
    assert.equal((limited.body as { error: string }).error, 'rate_limited');
    assert.ok(Number(limited.headers?.['retry-after']) > 0);
    // Another address is unaffected.
    assert.equal((await call('GET', '/api/directory', { query: { q: 'kira' }, ip: '192.0.2.11' })).status, 200);
    // A flood is audited once per window, not once per request.
    for (let i = 0; i < 10; i++) assert.equal((await call('GET', '/api/directory', { query: { q: 'kira' }, ip: '192.0.2.10' })).status, 429);
    const audited = await pool.query(`select count(*)::int as n from public.audit_events where action = 'rate_limit.exceeded' and metadata->>'rule' = 'directory_ip'`);
    assert.equal(audited.rows[0].n, 1);
  });

  test('repeated invalid tokens lock the address out of token checks, even for a valid token', async () => {
    const valid = await rotate(U.ownerA, SLUG_A);
    const ip = '192.0.2.20';
    assert.equal((await call('POST', '/api/join/preview', { body: { token: bogus(1) }, ip })).status, 404);
    assert.equal((await call('POST', '/api/join/preview', { body: { token: bogus(2) }, ip })).status, 404);
    const locked = await call('POST', '/api/join/preview', { body: { token: valid }, ip });
    assert.equal(locked.status, 429);
    const joiner = await createUser(pool);
    assert.equal((await call('POST', '/api/join', { as: joiner, body: { via: 'qr', token: valid }, ip })).status, 429);
    // The same valid token still works from a clean address.
    assert.equal((await call('POST', '/api/join', { as: joiner, body: { via: 'qr', token: valid }, ip: '192.0.2.21' })).status, 201);
    // The lockout start is audited exactly once; repeated 429s during the lockout add no rows.
    for (let i = 0; i < 5; i++) await call('POST', '/api/join/preview', { body: { token: valid }, ip });
    const lockouts = await pool.query(`select count(*)::int as n from public.audit_events where action = 'rate_limit.lockout_started' and metadata->>'rule' = 'invalid_token_ip'`);
    assert.equal(lockouts.rows[0].n, 1);
    assert.ok(!(await auditFor(pool, joiner)).some((e) => e.action.startsWith('rate_limit.')));
  });

  test('join attempts are limited per authenticated user across addresses', async () => {
    const user = await createUser(pool);
    const statuses: number[] = [];
    for (let i = 0; i < 4; i++) {
      statuses.push((await call('POST', '/api/join', { as: user, body: { via: 'directory', gym: 'ntinda-strength-lab' }, ip: `198.51.100.${i + 1}` })).status);
    }
    assert.deepEqual(statuses, [403, 403, 403, 429]);
  });

  test('a missing client address fails closed instead of sharing one global bucket', async () => {
    const before = (await pool.query('select count(*)::int as n from private.rate_limit_counters')).rows[0].n;
    for (const [method, path, body] of [
      ['GET', '/api/directory', undefined],
      ['POST', '/api/join/preview', { token: bogus(9) }],
    ] as const) {
      const res = await api({ method, path, headers: {}, query: { q: 'kira' }, body });
      assert.deepEqual([res.status, res.body], [500, { error: 'client_address_unavailable' }], path);
    }
    const after = (await pool.query('select count(*)::int as n from private.rate_limit_counters')).rows[0].n;
    assert.equal(after, before, 'no shared bucket was created');
    // A deployment-provided resolver (trusted proxy) is honoured.
    const behindProxy = createOnboardingApi({
      pool, verifier: { verify: async () => null }, appOrigin: APP_ORIGIN,
      clientAddress: (req) => req.headers['x-real-ip-from-edge'],
    });
    const ok = await behindProxy({ method: 'GET', path: '/api/directory', headers: { 'x-real-ip-from-edge': '203.0.113.7' }, query: { q: 'kira' } });
    assert.equal(ok.status, 200);
  });

  test('token rotate/revoke are limited per acting admin', async () => {
    const { call: limited } = harness(pool, { token_admin_user: { limit: 2, windowSeconds: 3600 } });
    const statuses: number[] = [];
    for (let i = 0; i < 3; i++) statuses.push((await limited('POST', '/api/staff/join-tokens/rotate', { as: U.adminB, gym: 'ntinda-strength-lab' })).status);
    assert.deepEqual(statuses, [201, 201, 429]);
  });

  test('concurrent rotations serialise: all succeed, exactly one token stays active', async () => {
    const results = await Promise.all(Array.from({ length: 6 }, () => call('POST', '/api/staff/join-tokens/rotate', { as: U.ownerB, gym: 'ntinda-strength-lab' })));
    assert.deepEqual(results.map((r) => r.status), [201, 201, 201, 201, 201, 201]);
    const active = await pool.query<{ token_hash: string }>(`select token_hash from public.gym_join_tokens t join public.gyms g on g.id = t.gym_id where g.slug = 'ntinda-strength-lab' and t.status = 'active'`);
    assert.equal(active.rowCount, 1);
    // ...and it is one of the returned tokens (the last to commit).
    const issued = results.map((r) => (r.body as { token: string }).token);
    assert.ok(issued.map(hashJoinToken).includes(active.rows[0]!.token_hash));
  });

  test('rate-limit state stores only digests, never raw addresses or user ids', async () => {
    const { rows } = await pool.query<{ bucket: string }>('select bucket from private.rate_limit_counters');
    assert.ok(rows.length > 0);
    for (const { bucket } of rows) {
      assert.match(bucket, /^[a-z_]+:[A-Za-z0-9_-]{43}$/);
      assert.ok(!bucket.includes('192.0.2'));
    }
  });
});
