// AC3: join tokens and discovery are rate-limited (per address and per user),
// with an audited 429 and a lockout after repeated invalid tokens.
import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import { U } from '../helpers/db.ts';
import { auditFor, createUser, freshDatabase, harness, SLUG_A } from '../helpers/onboarding.ts';

const pool = await freshDatabase();
const { call, rotate } = harness(pool, {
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
    assert.ok((await auditFor(pool, joiner)).some((e) => e.action === 'rate_limit.exceeded' && e.metadata.rule === 'invalid_token_ip'));
  });

  test('join attempts are limited per authenticated user across addresses', async () => {
    const user = await createUser(pool);
    const statuses: number[] = [];
    for (let i = 0; i < 4; i++) {
      statuses.push((await call('POST', '/api/join', { as: user, body: { via: 'directory', gym: 'ntinda-strength-lab' }, ip: `198.51.100.${i + 1}` })).status);
    }
    assert.deepEqual(statuses, [403, 403, 403, 429]);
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
