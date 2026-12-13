// Pure unit tests for W2 contracts: theme sanitisation, role-aware onboarding,
// token format, JWT verification and secret non-leakage.
import assert from 'node:assert/strict';
import { createHmac, generateKeyPairSync, sign, type KeyObject } from 'node:crypto';
import { inspect } from 'node:util';
import { describe, test } from 'node:test';
import {
  DEFAULT_THEME, JOIN_TOKEN_PATTERN, joinUrl, normalizePairingCode, onboardingPlan, sanitizeHouseRules, sanitizeTheme,
} from '../../src/domain/onboarding.ts';
import { createJwksVerifier, loadAuthVerifier, type Jwk } from '../../src/server/onboarding/auth.ts';
import { generateJoinToken, hashJoinToken } from '../../src/server/onboarding/join-tokens.ts';
import { canRecoverFor, hashDeviceSecret } from '../../src/server/onboarding/devices.ts';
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

describe('Neon Auth JWT verification (deployment contract)', () => {
  // Shapes observed on the Neon dev branch (ADR 0006 §2): EdDSA/Ed25519, iss = aud = Auth origin, 15-minute exp.
  const issuer = 'https://ep-x.neonauth.invalid';
  const sub = '0f000000-0000-4000-8000-000000000001';
  const now = 1_800_000_000;
  const good = { iss: issuer, aud: issuer, sub, id: sub, role: 'authenticated', emailVerified: true, banned: false, iat: now, exp: now + 900 };
  const enc = (o: object) => Buffer.from(JSON.stringify(o)).toString('base64url');
  const hs = (header: object, payload: object, key: string) => {
    const input = `${enc(header)}.${enc(payload)}`;
    return `${input}.${createHmac('sha256', key).update(input).digest('base64url')}`;
  };
  const ed = generateKeyPairSync('ed25519');
  const ec = generateKeyPairSync('ec', { namedCurve: 'P-256' });
  const eddsa = (kid: string, payload: object, key: KeyObject = ed.privateKey) => {
    const input = `${enc({ alg: 'EdDSA', kid })}.${enc(payload)}`;
    return `${input}.${sign(null, Buffer.from(input), key).toString('base64url')}`;
  };
  const es256 = (kid: string, payload: object) => {
    const input = `${enc({ alg: 'ES256', kid })}.${enc(payload)}`;
    return `${input}.${sign('sha256', Buffer.from(input), { key: ec.privateKey, dsaEncoding: 'ieee-p1363' }).toString('base64url')}`;
  };
  const jwk = (k: KeyObject, kid: string, alg: string): Jwk => ({ ...(k.export({ format: 'jwk' }) as Jwk), kid, alg });

  test('JWKS: accepts EdDSA tokens from the branch key set, returning only the subject', async () => {
    const v = createJwksVerifier({ issuer, now: () => now, fetchJwks: async () => ({ keys: [jwk(ed.publicKey, 'k1', 'EdDSA')] }) });
    assert.deepEqual(await v.verify(eddsa('k1', good)), { userId: sub });
    assert.deepEqual(await v.verify(eddsa('k1', { ...good, aud: [issuer] })), { userId: sub });
  });

  test('JWKS: rejects wrong issuer/audience/role, expiry, banned, unverified-email or anonymous users, unknown kid, other algorithms and forged signatures', async () => {
    const other = generateKeyPairSync('ed25519');
    const v = createJwksVerifier({ issuer, now: () => now, fetchJwks: async () => ({ keys: [jwk(ed.publicKey, 'k1', 'EdDSA'), jwk(ec.publicKey, 'ec1', 'ES256')] }) });
    const cases = [
      eddsa('k1', { ...good, iss: 'https://ep-evil.neonauth.invalid' }),
      eddsa('k1', { ...good, iss: undefined }),
      eddsa('k1', { ...good, aud: 'authenticated' }),
      eddsa('k1', { ...good, role: 'service_role' }),
      eddsa('k1', { ...good, exp: now - 120 }),
      eddsa('k1', { ...good, nbf: now + 120 }),
      eddsa('k1', { ...good, banned: true }),
      eddsa('k1', { ...good, emailVerified: false }), // e.g. an email/password sign-up on someone else's address
      eddsa('k1', { ...good, emailVerified: undefined }),
      eddsa('k1', { ...good, emailVerified: 'true' }),
      eddsa('k1', { ...good, is_anonymous: true }),
      eddsa('k1', { ...good, sub: 'admin' }),
      eddsa('nope', good),
      eddsa('k1', good, other.privateKey),
      es256('ec1', good), // only EdDSA is accepted, even for a published ES256 key
      `${enc({ alg: 'none', kid: 'k1' })}.${enc(good)}.`,
      hs({ alg: 'HS256', kid: 'k1' }, good, 'whatever'), // no shared-secret path exists
    ];
    for (const token of cases) assert.equal(await v.verify(token), null, token.slice(0, 40));
  });

  test('JWKS: picks up a rotated key on an unknown kid (rate-limited refetch)', async () => {
    let t = now;
    const next = generateKeyPairSync('ed25519');
    let set = [jwk(ed.publicKey, 'k1', 'EdDSA')];
    let fetches = 0;
    const v = createJwksVerifier({ issuer, now: () => t, fetchJwks: async () => { fetches++; return { keys: set }; } });
    assert.ok(await v.verify(eddsa('k1', { ...good, exp: t + 60 })));
    set = [jwk(ed.publicKey, 'k1', 'EdDSA'), jwk(next.publicKey, 'k2', 'EdDSA')];
    // Within the cooldown an unknown kid does not hammer the JWKS endpoint.
    assert.equal(await v.verify(eddsa('k2', { ...good, exp: t + 60 }, next.privateKey)), null);
    t += 31;
    assert.ok(await v.verify(eddsa('k2', { ...good, exp: t + 60 }, next.privateKey)));
    assert.equal(fetches, 2);
  });

  test('loadAuthVerifier derives issuer (origin) and JWKS URL from NEON_AUTH_BASE_URL; secrets never print', async () => {
    assert.throws(() => loadAuthVerifier({}), /NEON_AUTH_BASE_URL is not set/);
    assert.throws(() => loadAuthVerifier({ NEON_AUTH_BASE_URL: 'http://ep-x.neonauth.invalid/neondb/auth' }), /https origin/);
    assert.throws(() => createJwksVerifier({ issuer: 'https://ep-x.neonauth.invalid/neondb/auth', fetchJwks: async () => ({ keys: [] }) }), /origin/);
    const urls: string[] = [];
    const fakeFetch = (async (url: string) => {
      urls.push(String(url));
      return new Response(JSON.stringify({ keys: [jwk(ed.publicKey, 'k1', 'EdDSA')] }), { status: 200 });
    }) as typeof fetch;
    const v = loadAuthVerifier({ NEON_AUTH_BASE_URL: 'https://ep-x.neonauth.invalid/neondb/auth/' }, fakeFetch);
    const live = { ...good, exp: Math.floor(Date.now() / 1000) + 60 };
    assert.deepEqual(await v.verify(eddsa('k1', live)), { userId: sub });
    assert.deepEqual(urls, ['https://ep-x.neonauth.invalid/neondb/auth/.well-known/jwks.json']);
    const secret = 'unit-test-secret-unit-test-secret-xx';
    const wrapped = new SecretValue(secret);
    assert.ok(!inspect(wrapped).includes(secret) && !JSON.stringify({ wrapped }).includes(secret));
  });
});

describe('pairing codes', () => {
  test('normalisation accepts display forms and rejects ambiguous or malformed input', () => {
    assert.equal(normalizePairingCode('abcd-efgh'), 'ABCDEFGH');
    assert.equal(normalizePairingCode(' ABCD EFGH '), 'ABCDEFGH');
    for (const bad of ['ABCD-EFG', 'ABCD-EFGI', 'ABCD-EFG0', 'ABCD-EFG1', 'ABCD-EFGO', 12345678, null, 'A'.repeat(30)]) {
      assert.equal(normalizePairingCode(bad), null, String(bad));
    }
  });

  test('staff recovery role hierarchy mirrors W1 can_assign_role', () => {
    assert.ok(canRecoverFor('owner', 'admin') && canRecoverFor('owner', 'owner'));
    assert.ok(canRecoverFor('admin', 'staff') && !canRecoverFor('admin', 'admin') && !canRecoverFor('admin', 'owner'));
    assert.ok(canRecoverFor('staff', 'member') && canRecoverFor('staff', 'trainer'));
    assert.ok(!canRecoverFor('staff', 'staff') && !canRecoverFor('staff', 'admin') && !canRecoverFor('member', 'member'));
  });
});
