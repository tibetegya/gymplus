// The Phase 1 HTTP entrypoint (src/server/http.ts + main.ts) over real HTTP:
// what it serves to browsers (and what it never serves), the public config,
// internal-only metrics, the trusted-proxy client address, the body limit, the
// SSE route, startup configuration, and the PWA's own sync stack (fetch
// transport + IndexedDB outbox) against the composed API.
import assert from 'node:assert/strict';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { after, before, describe, test } from 'node:test';
import { IDBFactory } from 'fake-indexeddb';
import { IdbOutboxStore } from '../../src/domain/idb-outbox-store.ts';
import { createFetchTransport, WorkoutOutbox } from '../../src/domain/workout-outbox.ts';
import { createReceptionFeed, type ReceptionFeed } from '../../src/server/access/feed.ts';
import { clientAddressFor, createApp } from '../../src/server/http.ts';
import { catalogFromEnv, readConfig } from '../../src/server/main.ts';
import { createObservability } from '../../src/server/observability.ts';
import { combineVerifiers, createJwksVerifier } from '../../src/server/onboarding/auth.ts';
import { CatalogUnavailableError } from '../../src/server/workouts/opengym-adapter.ts';
import { PASS_KEY } from '../helpers/access.ts';
import { createUser, freshDatabase, ISSUER, mintJwt, SLUG_A, TEST_JWKS } from '../helpers/onboarding.ts';
import { staticCatalog } from '../helpers/workouts.ts';

const pool = await freshDatabase();
let feed: ReceptionFeed;
let server: Server;
let metrics: Server;
let proxied: Server;
let base = '';
let metricsBase = '';
let proxiedBase = '';

function deps(trustedProxyHops = 0) {
  return {
    pool, feed, trustedProxyHops,
    verifier: combineVerifiers({ jwks: createJwksVerifier({ issuer: ISSUER, fetchJwks: async () => TEST_JWKS }) }),
    appOrigin: 'https://app.gymplus.invalid',
    passKey: PASS_KEY,
    catalog: staticCatalog(),
    obs: createObservability({ sink: () => undefined }),
    publicConfig: { supabaseUrl: 'https://project.supabase.invalid', supabaseAnonKey: 'anon-public-key' },
  };
}

const listen = async (s: Server) => {
  await new Promise<void>((resolve) => s.listen(0, '127.0.0.1', resolve));
  return `http://127.0.0.1:${(s.address() as AddressInfo).port}`;
};

// Suite-level hooks run before freshDatabase()'s file-level teardown ends the pool.
describe('HTTP entrypoint', () => {
  before(async () => {
    feed = await createReceptionFeed(pool);
    const app = createApp(deps());
    server = createServer((req, res) => void app.handler(req, res));
    metrics = createServer(app.metricsHandler);
    const behindProxy = createApp(deps(1));
    proxied = createServer((req, res) => void behindProxy.handler(req, res));
    [base, metricsBase, proxiedBase] = await Promise.all([listen(server), listen(metrics), listen(proxied)]);
  });

  after(async () => {
    for (const s of [server, metrics, proxied]) {
      s.closeAllConnections();
      await new Promise((r) => s.close(r));
    }
    await feed.close();
  });

  describe('browser-facing surface', () => {
    test('shell routes serve the PWA with a strict CSP; client modules are served type-stripped as JavaScript', async () => {
      for (const path of ['/', '/join', '/check-in', '/reception', '/about']) {
        const res = await fetch(base + path);
        assert.equal(res.status, 200, path);
        assert.match(res.headers.get('content-type')!, /^text\/html/);
        const csp = res.headers.get('content-security-policy')!;
        assert.match(csp, /default-src 'self'/);
        assert.match(csp, /script-src 'self';/);
        assert.match(csp, /connect-src 'self' https:\/\/project\.supabase\.invalid/);
        assert.match(csp, /frame-ancestors 'none'/);
        assert.equal(res.headers.get('x-content-type-options'), 'nosniff');
        assert.match(await res.text(), /<script type="module" src="\/app\/web\/app\.ts">/);
      }
      for (const path of ['/app/web/app.ts', '/app/domain/workout-outbox.ts', '/sw.js', '/vendor/qrcode.mjs']) {
        const res = await fetch(base + path);
        assert.equal(res.status, 200, path);
        assert.match(res.headers.get('content-type')!, /^text\/javascript/);
        const js = await res.text();
        assert.doesNotMatch(js, /^\s*import type |: Promise<|interface \w+ \{/m, `${path} still has TypeScript syntax`);
      }
      assert.match(await (await fetch(`${base}/app.css`)).text(), /--primary/);
      assert.equal((await fetch(`${base}/manifest.webmanifest`)).headers.get('content-type'), 'application/manifest+json');
    });

    test('server-only code, other files and traversal attempts are never served', async () => {
      for (const path of [
        '/app/server/env.ts', '/app/server/main.ts', '/app/web/../server/env.ts', '/app/web/%2e%2e/server/env.ts', '/app/domain/..%2fserver/env.ts',
        '/app/web/index.html', '/app/domain/APP.ts', '/app/web/app.js', '/src/server/env.ts', '/package.json', '/.env', '/node_modules/pg/package.json',
        '/vendor/qrcode.js', '/app/domain/nope.ts', '/random',
      ]) {
        const res = await fetch(base + path);
        assert.equal(res.status, 404, path);
        assert.doesNotMatch(await res.text(), /SERVICE_ROLE|loadPassKey|process\.env/, path);
      }
      assert.equal((await fetch(`${base}/`, { method: 'POST' })).status, 404);
    });

    test('/config.json carries only the public Supabase URL and anon key', async () => {
      const res = await fetch(`${base}/config.json`);
      assert.equal(res.headers.get('cache-control'), 'no-store');
      const text = await res.text();
      assert.deepEqual(JSON.parse(text), { supabaseUrl: 'https://project.supabase.invalid', supabaseAnonKey: 'anon-public-key' });
      assert.ok(!text.includes(PASS_KEY.reveal()));
    });

    test('metrics are only on the internal listener', async () => {
      assert.equal((await fetch(`${base}/metrics`)).status, 404);
      await fetch(`${base}/api/me/gyms`);
      const res = await fetch(`${metricsBase}/metrics`);
      assert.equal(res.status, 200);
      assert.match(await res.text(), /gymplus_http_requests_total\{route="GET \/api\/me\/gyms",status="401"\} 1/);
      assert.equal((await fetch(`${metricsBase}/healthz`)).status, 200);
      assert.equal((await fetch(`${metricsBase}/`)).status, 404);
    });
  });

  describe('API mounting', () => {
    test('every API answers through the W5 instrumentation (request id, no-store)', async () => {
      for (const [method, path] of [['GET', '/api/me/gyms'], ['GET', '/api/workouts/exercises'], ['GET', '/api/me/pass'], ['POST', '/api/access/check-in'], ['GET', '/api/reception/desks']]) {
        const res = await fetch(base + path, { method });
        assert.equal(res.status, 401, `${method} ${path}`);
        assert.match(res.headers.get('x-request-id')!, /^[0-9a-f]{16}$/);
        assert.equal(res.headers.get('cache-control'), 'no-store');
      }
      assert.equal((await fetch(`${base}/api/nope`)).status, 404);
    });

    test('the reception SSE stream is mounted behind its tablet authorization', async () => {
      const anon = await fetch(`${base}/api/reception/stream`);
      assert.equal(anon.status, 401);
      assert.ok(anon.headers.get('x-request-id'));
      const member = await createUser(pool, 'sse');
      const res = await fetch(`${base}/api/reception/stream`, { headers: { authorization: `Bearer ${mintJwt(member)}` } });
      assert.equal(res.status, 403, 'not a member of any gym');
      assert.equal((await fetch(`${base}/api/reception/stream`, { method: 'POST' })).status, 404);
    });

    test('a full 50-event sync batch fits the workout body limit; larger bodies get 413', async () => {
      const token = mintJwt(await createUser(pool, 'body'));
      const big = (bytes: number) => fetch(`${base}/api/me/workouts/events`, {
        method: 'POST', headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
        body: JSON.stringify({ events: [{ pad: 'x'.repeat(bytes) }] }),
      });
      assert.notEqual((await big(40 * 1024)).status, 413, '40 KiB is under the 64 KiB workout limit');
      assert.equal((await big(70 * 1024)).status, 413);
    });

    test('behind a proxy the client address is the entry the trusted proxy appended, and fails closed without it', async () => {
      const pick = clientAddressFor(1);
      assert.equal(pick({ method: 'GET', path: '/', headers: { 'x-forwarded-for': '6.6.6.6, 10.9.0.7' } }), '10.9.0.7', 'spoofed left entries are ignored');
      assert.equal(pick({ method: 'GET', path: '/', headers: {} }), undefined);
      assert.equal(clientAddressFor(2)({ method: 'GET', path: '/', headers: { 'x-forwarded-for': '1.1.1.1, 2.2.2.2, 3.3.3.3' } }), '2.2.2.2');
      assert.equal(clientAddressFor(0)({ method: 'GET', path: '/', headers: { 'x-forwarded-for': '1.1.1.1' }, remoteAddress: '127.0.0.1' }), '127.0.0.1');
      assert.throws(() => clientAddressFor(-1));

      const noHeader = await fetch(`${proxiedBase}/api/directory?q=kira`);
      assert.equal(noHeader.status, 500);
      assert.equal((await noHeader.json() as { error: string }).error, 'client_address_unavailable');
      assert.equal((await fetch(`${proxiedBase}/api/directory?q=kira`, { headers: { 'x-forwarded-for': '10.9.0.8' } })).status, 200);
    });
  });

  describe('the PWA sync stack against the composed API', () => {
    test('join -> trusted device -> IndexedDB outbox over fetch: synced once, replays are duplicates', async () => {
      const user = await createUser(pool, 'stack');
      const token = mintJwt(user);
      const call = (path: string, body: unknown, extra: Record<string, string> = {}) => fetch(base + path, {
        method: 'POST', headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json', ...extra }, body: JSON.stringify(body),
      });
      assert.equal((await call('/api/join', { via: 'directory', gym: SLUG_A })).status, 201);
      const secret = Buffer.from(crypto.getRandomValues(new Uint8Array(32))).toString('base64url');
      assert.equal((await call('/api/me/devices', { device_secret: secret }, { 'x-gymplus-gym': SLUG_A })).status, 201);

      const store = await IdbOutboxStore.open({ userKey: 'stack-user-key', factory: new IDBFactory() });
      const outbox = new WorkoutOutbox(store);
      const session = crypto.randomUUID();
      await outbox.record(SLUG_A, session, { type: 'session_started', data: {} });
      await outbox.record(SLUG_A, session, { type: 'set_logged', data: { exercise_ref: 'opengym:push-up', reps: 12, weight_kg: 0 } });
      const transport = createFetchTransport({ baseUrl: base, getAccessToken: async () => token });
      const report = await outbox.flush(transport);
      assert.deepEqual({ sent: report.sent, synced: report.synced, failed: report.failed }, { sent: 2, synced: 2, failed: 0 });

      // A lost response: the phone resends the same events; the server answers duplicate.
      const events = (await outbox.entries()).map((e) => e.event);
      const replay = await transport.push(SLUG_A, events);
      assert.ok(replay.ok);
      assert.deepEqual(replay.ok && replay.results.map((r) => r.status), ['duplicate', 'duplicate']);
      const { rows } = await pool.query('select count(*)::int as n from public.workout_events w join public.gym_memberships m on m.id = w.membership_id where m.user_id = $1', [user]);
      assert.equal(rows[0].n, 2);
      store.close();
    });
  });

  describe('startup configuration (npm start)', () => {
    const env = {
      GYMPLUS_DATABASE_URL: 'postgres://app@db/postgres', SUPABASE_URL: 'https://ref.supabase.co/', SUPABASE_ANON_KEY: 'anon',
      APP_ORIGIN: 'https://gym.example/', TRUSTED_PROXY_HOPS: '1',
    };

    test('reads the documented variables and fails fast on missing or unsafe ones', () => {
      const c = readConfig(env);
      assert.equal(c.supabaseUrl, 'https://ref.supabase.co');
      assert.equal(c.appOrigin, 'https://gym.example');
      assert.equal(c.port, 8080);
      assert.equal(c.metricsHost, '127.0.0.1', 'metrics bind to loopback by default');
      assert.equal(c.trustedProxyHops, 1);
      assert.equal(readConfig({ ...env, SUPABASE_ANON_KEY: undefined, NEXT_PUBLIC_SUPABASE_ANON_KEY: 'pub' }).supabaseAnonKey, 'pub');
      assert.equal(readConfig({ ...env, APP_ORIGIN: 'http://localhost:8080' }).appOrigin, 'http://localhost:8080');
      for (const name of ['GYMPLUS_DATABASE_URL', 'SUPABASE_URL', 'SUPABASE_ANON_KEY', 'APP_ORIGIN'] as const) {
        assert.throws(() => readConfig({ ...env, [name]: undefined }), new RegExp(name === 'SUPABASE_ANON_KEY' ? 'ANON_KEY' : name));
      }
      assert.throws(() => readConfig({ ...env, APP_ORIGIN: 'http://gym.example' }), /https/);
      assert.throws(() => readConfig({ ...env, TRUSTED_PROXY_HOPS: 'two' }), /TRUSTED_PROXY_HOPS/);
    });

    test('without OPENGYM_FORK_URL the catalogue is unavailable (503), never a silent fallback', async () => {
      await assert.rejects(catalogFromEnv({}).catalog(), CatalogUnavailableError);
    });
  });
});
