import assert from 'node:assert/strict';
import { inspect } from 'node:util';
import { test } from 'node:test';
import { loadServerEnv, ServerOnlyError } from '../../src/server/env.ts';

const DB = 'postgres://gymplus_app:fixture-password-not-real-0002@ep-x.invalid/neondb';
const AUTH = 'https://ep-x.neonauth.invalid/neondb/auth';

test('database URL is wrapped and never printed', () => {
  const env = loadServerEnv({ NEON_AUTH_BASE_URL: `${AUTH}/`, GYMPLUS_DATABASE_URL: DB });
  assert.equal(env.databaseUrl.reveal(), DB);
  assert.equal(env.neonAuthBaseUrl, AUTH);
  for (const rendered of [String(env.databaseUrl), JSON.stringify(env), inspect(env), `${env.databaseUrl}`]) {
    assert.ok(!rendered.includes('fixture-password'), rendered);
  }
});

test('refuses NEXT_PUBLIC_* variables that would ship a secret to the browser', () => {
  for (const name of ['NEXT_PUBLIC_SERVICE_KEY', 'NEXT_PUBLIC_DATABASE_URL', 'NEXT_PUBLIC_AUTH_SECRET']) {
    assert.throws(
      () => loadServerEnv({ NEON_AUTH_BASE_URL: AUTH, GYMPLUS_DATABASE_URL: DB, [name]: DB }),
      (e: Error) => e instanceof ServerOnlyError && !e.message.includes('fixture-password'),
    );
  }
});

test('refuses to start while any Supabase setting is left over (no silent half-migration)', () => {
  for (const name of ['SUPABASE_URL', 'SUPABASE_SERVICE_ROLE_KEY', 'SUPABASE_JWT_SECRET', 'NEXT_PUBLIC_SUPABASE_ANON_KEY']) {
    assert.throws(
      () => loadServerEnv({ NEON_AUTH_BASE_URL: AUTH, GYMPLUS_DATABASE_URL: DB, [name]: 'legacy-value-xyz' }),
      (e: Error) => e instanceof ServerOnlyError && e.message.includes(name) && !e.message.includes('legacy-value-xyz'),
    );
  }
});

test('missing, non-https or pooled configuration fails without echoing values', () => {
  assert.throws(() => loadServerEnv({ GYMPLUS_DATABASE_URL: DB }), /NEON_AUTH_BASE_URL is not set/);
  assert.throws(() => loadServerEnv({ NEON_AUTH_BASE_URL: AUTH }), /GYMPLUS_DATABASE_URL is not set/);
  assert.throws(() => loadServerEnv({ NEON_AUTH_BASE_URL: 'http://ep-x.invalid/neondb/auth', GYMPLUS_DATABASE_URL: DB }), /https/);
  const pooled = 'postgresql://gymplus_app:fixture-password-not-real-0002@ep-x-pooler.c-2.eu-central-1.aws.neon.tech/neondb?sslmode=require';
  assert.throws(() => loadServerEnv({ NEON_AUTH_BASE_URL: AUTH, GYMPLUS_DATABASE_URL: pooled }),
    (e: Error) => /-pooler/.test(e.message) && !e.message.includes('fixture-password'));
  const direct = pooled.replace('-pooler', '');
  assert.equal(loadServerEnv({ NEON_AUTH_BASE_URL: AUTH, GYMPLUS_DATABASE_URL: direct }).databaseUrl.reveal(), direct);
});

test('refuses to load in a browser-like runtime', () => {
  const g = globalThis as { window?: unknown };
  g.window = {};
  try {
    assert.throws(() => loadServerEnv({ NEON_AUTH_BASE_URL: AUTH, GYMPLUS_DATABASE_URL: DB }), ServerOnlyError);
  } finally {
    delete g.window;
  }
});
