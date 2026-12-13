// W5 release gate, issue #3 AC2: cross-tenant and privilege-boundary regression
// matrix over EVERY HTTP route of the integrated pilot (W2 onboarding, W3
// workouts, W4 access), mounted together exactly as a deployment would: 23
// request/response routes on the instrumented API handler, plus the W4
// reception SSE stream (GET /api/reception/stream) probed over real HTTP on its
// node:http handler behind instrumentStream.
//
// The route list is read from the source (method + path literals in any quote
// style, and every node:http handler file must declare its route that way), so
// a new route that is not added to ROUTES below fails this file. For every tenant-scoped route the matrix
// tries: no token, a forged token, an outsider, a member of gym B selecting
// gym A, a former (ended) member, and tenant/identity smuggling in the body.
// Privilege tests try each staff/admin route from the next role down. Every
// response is scanned for gym A data, and no request may produce a 500.
import assert from 'node:assert/strict';
import { generateKeyPairSync, randomUUID, sign } from 'node:crypto';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { join, relative } from 'node:path';
import { after, before, describe, test } from 'node:test';
import { computeIdempotencyKey, type WorkoutEventBody } from '../../src/domain/workouts.ts';
import { RECEPTION_STREAM_ROUTE } from '../../src/server/access/api.ts';
import { createReceptionFeed, type ReceptionFeed } from '../../src/server/access/feed.ts';
import type { ApiResponse } from '../../src/server/onboarding/api.ts';
import { accessHarness, DESK_A, DESK_B } from '../helpers/access.ts';
import { DEV, GYM_A, U } from '../helpers/db.ts';
import { freshDatabase, ISSUER, mintJwt, newDeviceSecret, SLUG_A, SLUG_B, type CallOptions } from '../helpers/onboarding.ts';
import { idem, pilotHarness } from '../helpers/pilot.ts';

const pool = await freshDatabase();
const h = pilotHarness(pool);
const { call } = h;

type Role = 'anon' | 'member' | 'staff' | 'admin';
interface RouteSpec {
  /** Lowest role that may use the route in its own gym. */
  minRole: Role;
  /** Tenant comes from the x-gymplus-gym selector (else from a token/challenge, or none). */
  scoped: boolean;
  /** Tablet routes also need the caller's trusted device. */
  tablet?: boolean;
  /** Served by a node:http handler (SSE), probed over real HTTP instead of the request handler. */
  sse?: boolean;
  body?: () => Promise<unknown> | unknown;
  query?: Record<string, string>;
}

const aEvent = async (): Promise<unknown> => {
  const body = {
    event_id: randomUUID(), session_id: randomUUID(), occurred_at: new Date().toISOString(), client_seq: 1,
    type: 'session_started', data: {},
  } as WorkoutEventBody;
  return { events: [{ ...body, idempotency_key: await computeIdempotencyKey(SLUG_A, body) }] };
};

const ROUTES: Record<string, RouteSpec> = {
  'GET /api/directory': { minRole: 'anon', scoped: false, query: { q: 'gym' } },
  'POST /api/join/preview': { minRole: 'anon', scoped: false, body: () => ({ gym: SLUG_A }) },
  'POST /api/join': { minRole: 'member', scoped: false, body: () => ({ via: 'directory', gym: SLUG_B }) },
  'GET /api/me/gyms': { minRole: 'member', scoped: false },
  'GET /api/me/gym': { minRole: 'member', scoped: true },
  'POST /api/me/devices': { minRole: 'member', scoped: true, body: () => ({ device_secret: newDeviceSecret() }) },
  'POST /api/me/devices/verify': { minRole: 'member', scoped: true, body: () => ({}) },
  'POST /api/me/devices/approve-replacement': { minRole: 'member', scoped: true, body: () => ({ pairing_code: 'ABCD-EFGH' }) },
  'GET /api/me/devices': { minRole: 'member', scoped: true },
  'GET /api/staff/devices/pending': { minRole: 'staff', scoped: true },
  'POST /api/staff/devices/recover': {
    minRole: 'staff', scoped: true,
    body: () => ({ device_ref: DEV.memberA, pairing_code: 'ABCD-EFGH', identity_verified_in_person: true }),
  },
  'GET /api/staff/join-tokens': { minRole: 'admin', scoped: true },
  'POST /api/staff/join-tokens/rotate': { minRole: 'admin', scoped: true, body: () => ({}) },
  'POST /api/staff/join-tokens/revoke': { minRole: 'admin', scoped: true, body: () => ({}) },
  'GET /api/workouts/exercises': { minRole: 'member', scoped: true },
  'POST /api/me/workouts/events': { minRole: 'member', scoped: true, body: aEvent },
  'GET /api/me/workouts/events': { minRole: 'member', scoped: true },
  'GET /api/reception/desks': { minRole: 'staff', scoped: true, tablet: true },
  'POST /api/reception/desks': { minRole: 'admin', scoped: true, tablet: true, body: () => ({ label: 'Back door' }) },
  'POST /api/reception/challenges': { minRole: 'staff', scoped: true, tablet: true, body: () => ({ desk_ref: DESK_A }) },
  'GET /api/reception/events': { minRole: 'staff', scoped: true, tablet: true, query: { desk_ref: DESK_A } },
  [RECEPTION_STREAM_ROUTE]: { minRole: 'staff', scoped: true, tablet: true, sse: true, query: { desk_ref: DESK_A } },
  'POST /api/access/check-in': { minRole: 'member', scoped: false, body: () => ({ challenge: 'gpc_AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA', idempotency_key: idem() }) },
  'GET /api/me/pass': { minRole: 'member', scoped: true },
};

const SERVER_ROOT = new URL('../../src/server', import.meta.url).pathname;
function serverFiles(): string[] {
  const files: string[] = [];
  const walk = (dir: string) => {
    for (const name of readdirSync(dir)) {
      const full = join(dir, name);
      if (statSync(full).isDirectory()) walk(full);
      else if (full.endsWith('.ts')) files.push(full);
    }
  };
  walk(SERVER_ROOT);
  return files;
}
const ROUTE_LITERAL = /['"`]((?:GET|POST|PUT|PATCH|DELETE) \/api\/[^'"`?\s]+)/g;

/** Every route the server code declares (method + path literal in any quote style). */
function declaredRoutes(): string[] {
  const routes = new Set<string>();
  for (const f of serverFiles()) for (const m of readFileSync(f, 'utf8').matchAll(ROUTE_LITERAL)) routes.add(m[1]!);
  return [...routes].sort();
}

// Generic node:http plumbing that serves no route of its own. http.ts (the
// entrypoint) only hands /api/* to the APIs above and serves static PWA files;
// tests/api/http-entrypoint.test.ts covers what it serves.
const NODE_HTTP_ADAPTERS = ['observability.ts', 'onboarding/node-http.ts', 'access/feed.ts', 'http.ts'];

// Markers that must never appear in a response to someone outside gym A.
const GYM_A_MARKERS = [GYM_A, 'Kira Iron House', '#10B981', 'Wipe equipment after use', 'Fixture Member A', 'Fixture Owner A', 'fixture.invalid', '+2567', DEV.memberA];
const responses: { label: string; res: ApiResponse }[] = [];

async function probe(label: string, route: string, o: CallOptions & { omitBody?: boolean; extraBody?: Record<string, unknown> } = {}): Promise<ApiResponse> {
  const [method, path] = route.split(' ') as [string, string];
  const spec = ROUTES[route]!;
  let body = o.omitBody ? undefined : o.body ?? (spec.body ? await spec.body() : undefined);
  if (o.extraBody) body = { ...(body as object), ...o.extraBody };
  const res = spec.sse ? await httpProbe(path, { ...o, query: o.query ?? spec.query }) : await call(method, path, { ...o, body, query: o.query ?? spec.query });
  responses.push({ label: `${label} ${route}`, res });
  return res;
}

// The SSE route is served over real HTTP by the node:http stream handler.
let feed: ReceptionFeed;
let server: Server;
let base = '';
// Suite-level hooks (in the outer describe below): they must close the feed's
// LISTEN connection before freshDatabase()'s file-level teardown ends the pool.
async function startStream(): Promise<void> {
  feed = await createReceptionFeed(pool, (error) => h.unexpected.push(error));
  server = createServer(h.streamHandler(feed));
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}
async function stopStream(): Promise<void> {
  server.closeAllConnections();
  await new Promise<void>((resolve) => server.close(() => resolve()));
  await feed.close();
}

function streamHeaders(o: CallOptions): Record<string, string> {
  const headers: Record<string, string> = {};
  for (const [k, v] of Object.entries(o.headers ?? {})) if (v !== undefined) headers[k] = v;
  if (o.token) headers.authorization = `Bearer ${o.token}`;
  else if (o.as) headers.authorization = `Bearer ${mintJwt(o.as)}`;
  if (o.gym) headers['x-gymplus-gym'] = o.gym;
  if (o.device) headers['x-gymplus-device'] = o.device;
  return headers;
}

/** One request to the SSE route; an opened stream is reported as { stream: 'open' } and closed. */
async function httpProbe(path: string, o: CallOptions): Promise<ApiResponse> {
  const url = new URL(path, base);
  for (const [k, v] of Object.entries(o.query ?? {})) url.searchParams.set(k, v);
  const abort = new AbortController();
  const res = await fetch(url, { headers: streamHeaders(o), signal: abort.signal });
  const headers = Object.fromEntries(res.headers);
  let body: unknown;
  if ((headers['content-type'] ?? '').startsWith('application/json')) body = await res.json();
  else {
    body = { stream: res.headers.get('content-type') };
    abort.abort();
  }
  return { status: res.status, body, headers };
}

/** Opens the stream and collects everything it sends for `ms`. */
async function listen(o: CallOptions & { query?: Record<string, string> }, ms: number): Promise<{ status: number; text: Promise<string> }> {
  const url = new URL('/api/reception/stream', base);
  for (const [k, v] of Object.entries(o.query ?? {})) url.searchParams.set(k, v);
  const abort = new AbortController();
  const res = await fetch(url, { headers: streamHeaders(o), signal: abort.signal });
  const text = (async () => {
    let out = '';
    const timer = setTimeout(() => abort.abort(), ms);
    try {
      const reader = res.body!.getReader();
      for (;;) {
        const chunk = await reader.read();
        if (chunk.done) break;
        out += new TextDecoder().decode(chunk.value);
      }
    } catch {
      // aborted after `ms`
    } finally {
      clearTimeout(timer);
    }
    return out;
  })();
  return { status: res.status, text };
}

// A token signed by a key the project does not publish.
const FOREIGN = generateKeyPairSync('ec', { namedCurve: 'P-256' });
function forgedJwt(sub: string): string {
  const enc = (o: object) => Buffer.from(JSON.stringify(o)).toString('base64url');
  const input = `${enc({ alg: 'ES256', typ: 'JWT', kid: 'w2-test-es256' })}.${enc({ iss: ISSUER, sub, aud: 'authenticated', role: 'authenticated', exp: Math.floor(Date.now() / 1000) + 600 })}`;
  return `${input}.${sign('sha256', Buffer.from(input), { key: FOREIGN.privateKey, dsaEncoding: 'ieee-p1363' }).toString('base64url')}`;
}

// Trusted devices for the privilege tests (first device of each membership is trusted).
const devices: Record<string, string> = {};
before(async () => {
  for (const [user, slug] of [[U.expiredA, SLUG_A], [U.staffA, SLUG_A], [U.adminA, SLUG_A], [U.adminB, SLUG_B], [U.memberB, SLUG_B], [U.multi, SLUG_B]] as const) {
    const secret = newDeviceSecret();
    const res = await call('POST', '/api/me/devices', { as: user, gym: slug, body: { device_secret: secret } });
    // memberB already has a fixture (pending) device row, so their new device is pending; that is fine for these probes.
    assert.ok(res.status === 201 || res.status === 200, JSON.stringify(res.body));
    devices[`${user}:${slug}`] = secret;
  }
});

describe('W5 cross-tenant and privilege matrix', () => {
  before(startStream);
  after(stopStream);

  describe('route inventory', () => {
    test('every declared route is covered by the matrix (a new route must be added here)', () => {
      assert.deepEqual(declaredRoutes(), Object.keys(ROUTES).sort());
      assert.equal(Object.keys(ROUTES).length, 24);
    });

    test('the reception SSE stream is in the matrix and every node:http handler file declares its route', () => {
      assert.equal(RECEPTION_STREAM_ROUTE, 'GET /api/reception/stream');
      assert.ok(declaredRoutes().includes(RECEPTION_STREAM_ROUTE));
      assert.equal(ROUTES[RECEPTION_STREAM_ROUTE]?.sse, true);
      for (const file of serverFiles()) {
        const text = readFileSync(file, 'utf8');
        if (!/\b(IncomingMessage|ServerResponse)\b/.test(text)) continue;
        const rel = relative(SERVER_ROOT, file);
        if (NODE_HTTP_ADAPTERS.includes(rel)) continue;
        assert.ok([...text.matchAll(ROUTE_LITERAL)].length > 0, `${rel} handles node:http requests but declares no 'METHOD /api/...' route`);
      }
    });

    test('the stream handler serves only its declared route', async () => {
      const tablet = { as: U.staffA, gym: SLUG_A, device: devices[`${U.staffA}:${SLUG_A}`] };
      for (const path of ['/api/reception/streams', '/api/reception/events', '/']) {
        const res = await fetch(new URL(path, base), { headers: streamHeaders(tablet) });
        assert.deepEqual([res.status, await res.json()], [404, { error: 'not_found' }], path);
      }
      const post = await fetch(new URL('/api/reception/stream', base), { method: 'POST', headers: streamHeaders(tablet) });
      assert.deepEqual([post.status, await post.json()], [404, { error: 'not_found' }]);
    });
  });

  describe('cross-tenant: nobody outside gym A can read or act in gym A', () => {
    for (const [route, spec] of Object.entries(ROUTES)) {
      if (spec.minRole === 'anon') continue;
      test(route, async () => {
        // No token / forged token / malformed scheme.
        assert.equal((await probe('no-token', route, { gym: SLUG_A })).status, 401);
        assert.equal((await probe('forged', route, { token: forgedJwt(U.memberA), gym: SLUG_A })).status, 401);
        assert.equal((await probe('basic-auth', route, { gym: SLUG_A, headers: { authorization: 'Basic YWRtaW46YWRtaW4=' } })).status, 401);

        if (spec.scoped) {
          // Outsider (no memberships), gym B member/admin selecting gym A, and an ended member.
          const outsider = await probe('outsider', route, { as: U.outsider, gym: SLUG_A });
          assert.equal(outsider.status, 403, JSON.stringify(outsider.body));
          for (const [who, user] of [['member-B', U.memberB], ['admin-B', U.adminB], ['owner-B', U.ownerB]] as const) {
            const res = await probe(who, route, { as: user, gym: SLUG_A, device: devices[`${user}:${SLUG_B}`] });
            assert.deepEqual([res.status, (res.body as { error: string }).error], [403, 'not_a_member_of_requested_gym'], `${who}: ${JSON.stringify(res.body)}`);
          }
          const ended = await probe('ended-member', route, { as: U.dual, gym: SLUG_B });
          assert.equal(ended.status, 403, JSON.stringify(ended.body));
          // A gym that does not exist is indistinguishable from one you do not belong to.
          const ghost = await probe('ghost-gym', route, { as: U.memberB, gym: 'no-such-gym' });
          assert.deepEqual([ghost.status, (ghost.body as { error: string }).error], [403, 'not_a_member_of_requested_gym']);
        }

        // Tenant/identity smuggling in bodies is refused, never honoured.
        if (route.startsWith('POST')) {
          for (const field of ['gym_id', 'membership_id', 'user_id', 'role']) {
            // Tablet routes authorise the tablet before reading the body, so smuggle as gym B's admin on its tablet.
            const who = spec.tablet ? { as: U.adminB, device: devices[`${U.adminB}:${SLUG_B}`] } : { as: U.memberB };
            const res = await probe(`smuggle-${field}`, route, { ...who, gym: SLUG_B, extraBody: { [field]: field === 'role' ? 'owner' : GYM_A } });
            assert.deepEqual([res.status, (res.body as { error: string }).error], [400, 'unexpected_field'], `${field}: ${JSON.stringify(res.body)}`);
          }
        }
      });
    }

    test('gym B staff cannot reach gym A objects by reference from inside gym B', async () => {
      const tablet = { as: U.adminB, gym: SLUG_B, device: devices[`${U.adminB}:${SLUG_B}`] };
      const desk = await probe('ref-desk', 'POST /api/reception/challenges', { ...tablet, body: { desk_ref: DESK_A } });
      assert.deepEqual([desk.status, (desk.body as { error: string }).error], [404, 'desk_not_found']);
      const feed = await probe('ref-feed', 'GET /api/reception/events', { ...tablet, query: { desk_ref: DESK_A } });
      assert.deepEqual([feed.status, (feed.body as { events: unknown[] }).events], [200, []]);
      const recover = await probe('ref-device', 'POST /api/staff/devices/recover', { ...tablet });
      assert.deepEqual([recover.status, (recover.body as { error: string }).error], [404, 'device_not_found']);
      const own = await probe('own-gyms', 'GET /api/me/gyms', { as: U.memberB });
      assert.equal(own.status, 200);
    });

    test('a gym B tablet streaming with desk_ref=<gym A desk> receives none of gym A\'s check-ins (gym A\'s own tablet does)', async () => {
      const tabletA = { as: U.staffA, gym: SLUG_A, device: devices[`${U.staffA}:${SLUG_A}`] };
      const tabletB = { as: U.adminB, gym: SLUG_B, device: devices[`${U.adminB}:${SLUG_B}`] };
      const spyDesk = await listen({ ...tabletB, query: { desk_ref: DESK_A } }, 1500);
      const spyAll = await listen(tabletB, 1500);
      const control = await listen({ ...tabletA, query: { desk_ref: DESK_A } }, 1500);
      assert.deepEqual([spyDesk.status, spyAll.status, control.status], [200, 200, 200]);

      const m = await accessHarness(pool).member(SLUG_A, U.ownerA, 'active', 'Fixture Streamer A');
      const issued = await call('POST', '/api/reception/challenges', { ...tabletA, body: { desk_ref: DESK_A } });
      const res = await call('POST', '/api/access/check-in', {
        as: m.userId, device: m.device, body: { challenge: (issued.body as { challenge: string }).challenge, idempotency_key: idem() },
      });
      assert.equal(res.status, 200, JSON.stringify(res.body));

      const [desk, all, own] = await Promise.all([spyDesk.text, spyAll.text, control.text]);
      assert.match(own, /event: access/, 'control: gym A tablet must receive its own check-in');
      for (const [label, text] of [['desk_ref=A', desk], ['all desks', all]] as const) {
        assert.doesNotMatch(text, /event: access/, `gym B tablet (${label}) received a gym A event`);
        for (const marker of [...GYM_A_MARKERS, 'Fixture S.', m.userId]) assert.ok(!text.includes(marker), `gym B tablet (${label}) saw "${marker}"`);
      }
    });

    test('a gym A live challenge decides nothing for a non-member of gym A', async () => {
      const tabletA = { as: U.staffA, gym: SLUG_A, device: devices[`${U.staffA}:${SLUG_A}`] };
      for (const user of [U.memberB, U.outsider]) {
        const issued = await call('POST', '/api/reception/challenges', { ...tabletA, body: { desk_ref: DESK_A } });
        const res = await probe('foreign-scan', 'POST /api/access/check-in', {
          as: user, device: devices[`${user}:${SLUG_B}`], body: { challenge: (issued.body as { challenge: string }).challenge, idempotency_key: idem() },
        });
        assert.deepEqual([res.status, (res.body as { reason: string }).reason], [403, 'tenant_mismatch']);
      }
    });
  });

  describe('privilege boundaries inside one gym', () => {
    const below: Record<Exclude<Role, 'anon' | 'member'>, { user: string; slug: string }[]> = {
      // Who sits just below each role: a member under staff; staff and a trainer under admin.
      staff: [{ user: U.expiredA, slug: SLUG_A }, { user: U.multi, slug: SLUG_B }],
      admin: [{ user: U.staffA, slug: SLUG_A }, { user: U.expiredA, slug: SLUG_A }],
    };
    for (const [route, spec] of Object.entries(ROUTES)) {
      if (spec.minRole !== 'staff' && spec.minRole !== 'admin') continue;
      test(`${route} is refused below ${spec.minRole}`, async () => {
        for (const { user, slug } of below[spec.minRole as 'staff' | 'admin']) {
          const body = route === 'POST /api/reception/challenges' ? { desk_ref: slug === SLUG_A ? DESK_A : DESK_B } : undefined;
          const res = await probe(`below-${spec.minRole}`, route, { as: user, gym: slug, device: devices[`${user}:${slug}`], ...(body ? { body } : {}) });
          assert.equal(res.status, 403, `${user} on ${route}: ${JSON.stringify(res.body)}`);
          assert.ok(['forbidden_role', 'device_not_trusted'].includes((res.body as { error: string }).error), JSON.stringify(res.body));
        }
      });
    }

    test('tablet routes need the staff member\'s own trusted device, not just the role', async () => {
      for (const route of Object.keys(ROUTES).filter((r) => ROUTES[r]!.tablet)) {
        for (const device of [undefined, newDeviceSecret(), devices[`${U.adminA}:${SLUG_A}`]]) {
          const res = await probe('tablet-device', route, { as: U.staffA, gym: SLUG_A, device });
          assert.equal(res.status, 403, `${route} with ${device ? 'a foreign' : 'no'} device: ${JSON.stringify(res.body)}`);
        }
      }
    });

    test('staff and trainers are not members at the desk: their check-in is role_not_eligible', async () => {
      const tabletA = { as: U.adminA, gym: SLUG_A, device: devices[`${U.adminA}:${SLUG_A}`] };
      const issued = await call('POST', '/api/reception/challenges', { ...tabletA, body: { desk_ref: DESK_A } });
      const res = await probe('staff-checkin', 'POST /api/access/check-in', {
        as: U.staffA, device: devices[`${U.staffA}:${SLUG_A}`], body: { challenge: (issued.body as { challenge: string }).challenge, idempotency_key: idem() },
      });
      assert.deepEqual([res.status, (res.body as { reason: string }).reason], [403, 'role_not_eligible']);
    });
  });

  describe('response hygiene across the whole matrix', () => {
    test('no probe leaked gym A data, internal errors or stack traces, and none hit a 500', () => {
      assert.ok(responses.length > 150, `matrix ran ${responses.length} probes`);
      for (const { label, res } of responses) {
        assert.ok(res.status < 500, `${label} -> ${res.status}`);
        const text = JSON.stringify(res.body);
        for (const marker of GYM_A_MARKERS) assert.ok(!text.includes(marker), `${label} leaked "${marker}": ${text}`);
        assert.doesNotMatch(text, /at .*\.ts:\d+|relation |violates|syntax error/i, `${label} leaked an internal error`);
        assert.equal(res.headers?.['cache-control'], 'no-store', `${label} must not be cacheable`);
        assert.match(res.headers?.['x-request-id'] ?? '', /^[0-9a-f]{16}$/, `${label} has no request id`);
      }
      assert.equal(h.unexpected.length, 0);
      const streamLogs = h.records.filter((r) => r.event === 'http.request' && r.route === RECEPTION_STREAM_ROUTE);
      assert.ok(streamLogs.some((r) => r.status === 200) && streamLogs.some((r) => r.status === 403 && r.error === 'not_a_member_of_requested_gym'),
        'the stream must log http.request for opened and refused connections');
    });
  });
});
