import assert from 'node:assert/strict';
import { inspect } from 'node:util';
import { test } from 'node:test';
import { loadServerEnv, ServerOnlyError } from '../../src/server/env.ts';

const KEY = 'fixture-service-role-key-not-real-0002';

test('service-role key is wrapped and never printed', () => {
  const env = loadServerEnv({ SUPABASE_URL: 'http://localhost', SUPABASE_SERVICE_ROLE_KEY: KEY });
  assert.equal(env.serviceRoleKey.reveal(), KEY);
  for (const rendered of [String(env.serviceRoleKey), JSON.stringify(env), inspect(env), `${env.serviceRoleKey}`]) {
    assert.ok(!rendered.includes(KEY), rendered);
  }
});

test('refuses NEXT_PUBLIC_* variables that would ship a secret to the browser', () => {
  assert.throws(
    () => loadServerEnv({ SUPABASE_URL: 'x', SUPABASE_SERVICE_ROLE_KEY: KEY, NEXT_PUBLIC_SUPABASE_SERVICE_ROLE_KEY: KEY }),
    (e: Error) => e instanceof ServerOnlyError && !e.message.includes(KEY),
  );
});

test('missing configuration fails without echoing values', () => {
  assert.throws(() => loadServerEnv({ SUPABASE_URL: 'x' }), /SUPABASE_SERVICE_ROLE_KEY is not set/);
});

test('refuses to load in a browser-like runtime', () => {
  const g = globalThis as { window?: unknown };
  g.window = {};
  try {
    assert.throws(() => loadServerEnv({ SUPABASE_URL: 'x', SUPABASE_SERVICE_ROLE_KEY: KEY }), ServerOnlyError);
  } finally {
    delete g.window;
  }
});
