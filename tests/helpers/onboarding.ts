// Harness for W2 API tests. These flows COMMIT (join, rotate, devices), so each
// test file gets its own clone of the template database built by
// scripts/run-tests.ts and never disturbs the rolled-back W1 suite.
import { createHmac, generateKeyPairSync, randomBytes, randomUUID, sign } from 'node:crypto';
import { after } from 'node:test';
import pg from 'pg';
import { combineVerifiers, createHs256Verifier, createJwksVerifier, type Jwk } from '../../src/server/onboarding/auth.ts';
import { createOnboardingApi, type ApiResponse } from '../../src/server/onboarding/api.ts';
import type { RateLimits } from '../../src/server/onboarding/rate-limit.ts';
import { SecretValue } from '../../src/server/env.ts';

export const JWT_SECRET = 'w2-test-only-jwt-secret-0123456789abcdef';
export const ISSUER = 'https://project.supabase.invalid/auth/v1';
/** Test signing key published through an in-memory JWKS, like a Supabase project's ES256 key. */
const SIGNING = generateKeyPairSync('ec', { namedCurve: 'P-256' });
export const SIGNING_KID = 'w2-test-es256';
export const TEST_JWKS: { keys: Jwk[] } = {
  keys: [{ ...(SIGNING.publicKey.export({ format: 'jwk' }) as Jwk), kid: SIGNING_KID, alg: 'ES256', use: 'sig' }],
};
export const APP_ORIGIN = 'https://app.gymplus.invalid';
export const UUID_RE = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i;

export async function freshDatabase(): Promise<pg.Pool> {
  const adminUrl = process.env.TEST_ADMIN_DATABASE_URL;
  const template = process.env.TEST_TEMPLATE_DB;
  if (!adminUrl || !template) throw new Error('TEST_ADMIN_DATABASE_URL/TEST_TEMPLATE_DB not set. Run `npm test`.');
  const name = `gymplus_clone_${process.pid}_${randomBytes(4).toString('hex')}`;
  const admin = new pg.Client({ connectionString: adminUrl });
  await admin.connect();
  for (let attempt = 0; ; attempt++) {
    try {
      await admin.query(`create database ${name} template ${template}`);
      break;
    } catch (error) {
      // Concurrent clones of the same template can collide briefly.
      if (attempt >= 20 || !/being accessed by other users/.test((error as Error).message)) throw error;
      await new Promise((r) => setTimeout(r, 100 + Math.random() * 200));
    }
  }
  const url = new URL(adminUrl);
  url.pathname = `/${name}`;
  const pool = new pg.Pool({ connectionString: url.toString(), max: 4 });
  // Idle clients killed by the teardown's forced drop must not surface as
  // uncaught errors after the tests have finished.
  pool.on('error', () => undefined);
  after(async () => {
    await pool.end();
    await admin.query(`drop database if exists ${name} with (force)`);
    await admin.end();
  });
  return pool;
}

/**
 * Mints a Supabase-style access token. Default: ES256 with the test JWKS key.
 * Passing a string as the third argument signs a LEGACY HS256 token with it.
 */
export function mintJwt(sub: string, claims: Record<string, unknown> = {}, hs256Secret?: string): string {
  const enc = (o: object) => Buffer.from(JSON.stringify(o)).toString('base64url');
  const header = enc(hs256Secret ? { alg: 'HS256', typ: 'JWT' } : { alg: 'ES256', typ: 'JWT', kid: SIGNING_KID });
  const payload = enc({
    iss: ISSUER,
    sub,
    aud: 'authenticated',
    role: 'authenticated',
    is_anonymous: false,
    exp: Math.floor(Date.now() / 1000) + 3600,
    ...claims,
  });
  const input = `${header}.${payload}`;
  const sig = hs256Secret
    ? createHmac('sha256', hs256Secret).update(input).digest('base64url')
    : sign('sha256', Buffer.from(input), { key: SIGNING.privateKey, dsaEncoding: 'ieee-p1363' }).toString('base64url');
  return `${input}.${sig}`;
}

/** Creates a fresh Supabase-style auth user (as Supabase Auth would on sign-up). */
export async function createUser(pool: pg.Pool, label = 'joiner'): Promise<string> {
  const id = randomUUID();
  await pool.query('insert into auth.users (id, email) values ($1, $2)', [id, `${label}-${id.slice(0, 8)}@fixture.invalid`]);
  return id;
}

export const newDeviceSecret = (): string => randomBytes(32).toString('base64url');

export interface CallOptions {
  as?: string;
  token?: string;
  body?: unknown;
  gym?: string;
  device?: string;
  ip?: string;
  query?: Record<string, string>;
  headers?: Record<string, string>;
}

export function harness(pool: pg.Pool, limits: Partial<RateLimits> = {}) {
  const api = createOnboardingApi({
    pool,
    verifier: combineVerifiers({
      jwks: createJwksVerifier({ issuer: ISSUER, fetchJwks: async () => TEST_JWKS }),
      hs256: createHs256Verifier(new SecretValue(JWT_SECRET), { issuer: ISSUER }),
    }),
    appOrigin: APP_ORIGIN,
    // Fixtures rotate tokens for every new member; the admin limit has its own test.
    limits: { token_admin_user: { limit: 10_000, windowSeconds: 600 }, ...limits },
    onUnexpectedError: (error) => console.error('unexpected API error:', error),
  });
  const call = (method: string, path: string, o: CallOptions = {}): Promise<ApiResponse> => {
    const headers: Record<string, string | undefined> = { ...o.headers };
    if (o.token) headers.authorization = `Bearer ${o.token}`;
    else if (o.as) headers.authorization = `Bearer ${mintJwt(o.as)}`;
    if (o.gym) headers['x-gymplus-gym'] = o.gym;
    if (o.device) headers['x-gymplus-device'] = o.device;
    return api({ method, path, headers, body: o.body, query: o.query, remoteAddress: o.ip ?? `10.0.0.${Math.floor(Math.random() * 250) + 1}` });
  };
  /** Owner/admin mints a fresh QR token for the gym they select. */
  const rotate = async (adminUserId: string, gymSlug: string): Promise<string> => {
    const res = await call('POST', '/api/staff/join-tokens/rotate', { as: adminUserId, gym: gymSlug });
    if (res.status !== 201) throw new Error(`rotate failed: ${JSON.stringify(res.body)}`);
    return (res.body as { token: string }).token;
  };
  return { api, call, rotate };
}

/** Audit rows for an actor, oldest first (superuser read; tests only). */
export async function auditFor(pool: pg.Pool, actorUserId: string) {
  const { rows } = await pool.query<{ action: string; result: string; reason: string | null; gym_id: string | null; metadata: Record<string, unknown> }>(
    `select action, result, reason, gym_id, metadata from public.audit_events where actor_user_id = $1 order by occurred_at, id`,
    [actorUserId],
  );
  return rows;
}

export const SLUG_A = 'kira-iron-house';
export const SLUG_B = 'ntinda-strength-lab';
