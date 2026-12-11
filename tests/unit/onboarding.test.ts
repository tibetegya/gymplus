// Pure unit tests for W2 contracts: theme sanitisation, role-aware onboarding,
// token format, JWT verification and secret non-leakage.
import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { inspect } from 'node:util';
import { describe, test } from 'node:test';
import {
  DEFAULT_THEME, JOIN_TOKEN_PATTERN, joinUrl, onboardingPlan, sanitizeHouseRules, sanitizeTheme,
} from '../../src/domain/onboarding.ts';
import { createHs256Verifier, loadAuthVerifier } from '../../src/server/onboarding/auth.ts';
import { generateJoinToken, hashJoinToken } from '../../src/server/onboarding/join-tokens.ts';
import { hashDeviceSecret } from '../../src/server/onboarding/devices.ts';
import { SecretValue } from '../../src/server/env.ts';

describe('sanitizeTheme', () => {
  test('keeps whitelisted presentation keys and drops everything else', () => {
    const t = sanitizeTheme({ primary_color: '#10b981', accent_color: '#064E3B', logo_url: 'https://cdn.example/logo.png', gym_id: 'x', secret: 'y' });
    assert.deepEqual(t, { primaryColor: '#10B981', accentColor: '#064E3B', logoUrl: 'https://cdn.example/logo.png' });
    assert.deepEqual(Object.keys(t).sort(), ['accentColor', 'logoUrl', 'primaryColor']);
  });

  test('rejects unsafe colours and non-https / credentialed logo URLs', () => {
    assert.deepEqual(sanitizeTheme({ primary_color: 'red;background:url(x)', logo_url: 'javascript:alert(1)' }), DEFAULT_THEME);
    assert.equal(sanitizeTheme({ logo_url: 'http://cdn.example/logo.png' }).logoUrl, null);
    assert.equal(sanitizeTheme({ logo_url: 'https://user:pw@cdn.example/logo.png' }).logoUrl, null);
    assert.deepEqual(sanitizeTheme(null), DEFAULT_THEME);
    assert.deepEqual(sanitizeTheme(['#000000']), DEFAULT_THEME);
  });

  test('house rules are trimmed strings, at most 20', () => {
    assert.deepEqual(sanitizeHouseRules([' a ', 2, '', null, 'b']), ['a', 'b']);
    assert.equal(sanitizeHouseRules(Array.from({ length: 30 }, (_, i) => `r${i}`)).length, 20);
    assert.deepEqual(sanitizeHouseRules('nope'), []);
  });
});

describe('onboardingPlan', () => {
  const facts = { hasProfileName: true, deviceTrusted: false, hasLiveEntitlement: false, hasActiveJoinToken: true };
  test('lands each role in its own home with role-specific steps', () => {
    assert.deepEqual(onboardingPlan('member', facts), {
      landing: 'member_home',
      steps: [{ key: 'profile', done: true }, { key: 'device', done: false }, { key: 'subscription', done: false }],
      complete: false,
    });
    assert.equal(onboardingPlan('trainer', facts).landing, 'trainer_home');
    assert.deepEqual(onboardingPlan('staff', facts).steps.map((s) => s.key), ['profile', 'device']);
    assert.deepEqual(onboardingPlan('owner', facts).steps.map((s) => s.key), ['profile', 'device', 'join_qr']);
    assert.equal(onboardingPlan('admin', { ...facts, deviceTrusted: true }).complete, true);
  });
});

describe('join tokens', () => {
  test('are prefixed 256-bit random values with no structure', () => {
    const tokens = new Set(Array.from({ length: 200 }, generateJoinToken));
    assert.equal(tokens.size, 200);
    for (const t of tokens) {
      assert.match(t, JOIN_TOKEN_PATTERN);
      assert.equal(Buffer.from(t.slice(4), 'base64url').length, 32);
    }
  });

  test('digests are deterministic, distinct from the token and fit the column check', () => {
    const t = generateJoinToken();
    assert.equal(hashJoinToken(t), hashJoinToken(t));
    assert.notEqual(hashJoinToken(t), t);
    assert.match(hashJoinToken(t), /^[A-Za-z0-9_-]{43}$/);
    // Device digests use a separate domain and fit the W1 device_key_hash check.
    assert.notEqual(hashDeviceSecret(t), hashJoinToken(t));
    assert.match(hashDeviceSecret(t), /^[A-Za-z0-9+/=_-]{16,128}$/);
  });

  test('QR URL carries the token in the fragment only', () => {
    const t = generateJoinToken();
    const url = new URL(joinUrl('https://app.example/', t));
    assert.equal(url.pathname, '/join');
    assert.equal(url.search, '');
    assert.equal(url.hash, `#${t}`);
  });
});

describe('Supabase JWT verifier', () => {
  const secret = 'unit-test-secret-unit-test-secret-xx';
  const sub = '0f000000-0000-4000-8000-000000000001';
  const sign = (header: object, payload: object, key = secret) => {
    const h = Buffer.from(JSON.stringify(header)).toString('base64url');
    const p = Buffer.from(JSON.stringify(payload)).toString('base64url');
    return `${h}.${p}.${createHmac('sha256', key).update(`${h}.${p}`).digest('base64url')}`;
  };
  const now = 1_800_000_000;
  const verifier = createHs256Verifier(new SecretValue(secret), { now: () => now });
  const good = { sub, aud: 'authenticated', role: 'authenticated', exp: now + 60 };

  test('accepts a valid authenticated session and returns only the subject', async () => {
    assert.deepEqual(await verifier.verify(sign({ alg: 'HS256' }, good)), { userId: sub });
  });

  test('rejects alg confusion, bad signatures, expiry, anon sessions and wrong roles', async () => {
    const cases = [
      sign({ alg: 'none' }, good),
      sign({ alg: 'HS512' }, good),
      sign({ alg: 'HS256' }, good, 'other-secret-other-secret-other-xx'),
      sign({ alg: 'HS256' }, { ...good, exp: now - 120 }),
      sign({ alg: 'HS256' }, { ...good, nbf: now + 120 }),
      sign({ alg: 'HS256' }, { ...good, is_anonymous: true }),
      sign({ alg: 'HS256' }, { ...good, role: 'anon' }),
      sign({ alg: 'HS256' }, { ...good, aud: 'service' }),
      sign({ alg: 'HS256' }, { ...good, sub: 'admin' }),
      sign({ alg: 'HS256' }, { ...good, exp: undefined }),
      `${sign({ alg: 'HS256' }, good).split('.').slice(0, 2).join('.')}.`,
      'garbage',
    ];
    for (const token of cases) assert.equal(await verifier.verify(token), null, token);
  });

  test('the JWT secret is never printed and its absence fails without echoing env', () => {
    const wrapped = new SecretValue(secret);
    assert.ok(!inspect(wrapped).includes(secret) && !JSON.stringify({ wrapped }).includes(secret));
    assert.throws(() => loadAuthVerifier({}), (e: Error) => /SUPABASE_JWT_SECRET is not set/.test(e.message));
    assert.ok(loadAuthVerifier({ SUPABASE_JWT_SECRET: secret }));
  });
});
