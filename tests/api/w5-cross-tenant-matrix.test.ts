// W5 release gate, issue #3 AC2: cross-tenant and privilege-boundary regression
// matrix over EVERY HTTP route of the integrated pilot (W2 onboarding, W3
// workouts, W4 access), mounted together exactly as a deployment would.
//
// The route list is read from the source, so a new route that is not added
// to ROUTES below fails this file. For every tenant-scoped route the matrix
// tries: no token, a forged token, an outsider, a member of gym B selecting
// gym A, a former (ended) member, and tenant/identity smuggling in the body.
// Privilege tests try each staff/admin route from the next role down. Every
// response is scanned for gym A data, and no request may produce a 500.
import assert from 'node:assert/strict';
import { generateKeyPairSync, randomUUID, sign } from 'node:crypto';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { before, describe, test } from 'node:test';
import { computeIdempotencyKey, type WorkoutEventBody } from '../../src/domain/workouts.ts';
import type { ApiResponse } from '../../src/server/onboarding/api.ts';
import { DESK_A, DESK_B } from '../helpers/access.ts';
import { DEV, GYM_A, U } from '../helpers/db.ts';
import { freshDatabase, ISSUER, newDeviceSecret, SLUG_A, SLUG_B, type CallOptions } from '../helpers/onboarding.ts';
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
  'POST /api/access/check-in': { minRole: 'member', scoped: false, body: () => ({ challenge: 'gpc_AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA', idempotency_key: idem() }) },
  'GET /api/me/pass': { minRole: 'member', scoped: true },
};

/** Every route the server code declares. */
function declaredRoutes(): string[] {
  const root = new URL('../../src/server', import.meta.url).pathname;
  const files: string[] = [];
  const walk = (dir: string) => {
    for (const name of readdirSync(dir)) {
      const full = join(dir, name);
      if (statSync(full).isDirectory()) walk(full);
      else if (full.endsWith('.ts')) files.push(full);
    }
  };
  walk(root);
  const routes = new Set<string>();
  for (const f of files) for (const m of readFileSync(f, 'utf8').matchAll(/'((?:GET|POST|PUT|PATCH|DELETE) \/api\/[^']+)'/g)) routes.add(m[1]!);
  return [...routes].sort();
}

// Markers that must never appear in a response to someone outside gym A.
const GYM_A_MARKERS = [GYM_A, 'Kira Iron House', '#10B981', 'Wipe equipment after use', 'Fixture Member A', 'Fixture Owner A', 'fixture.invalid', '+2567', DEV.memberA];
const responses: { label: string; res: ApiResponse }[] = [];

async function probe(label: string, route: string, o: CallOptions & { omitBody?: boolean; extraBody?: Record<string, unknown> } = {}): Promise<ApiResponse> {
  const [method, path] = route.split(' ') as [string, string];
  const spec = ROUTES[route]!;
  let body = o.omitBody ? undefined : o.body ?? (spec.body ? await spec.body() : undefined);
  if (o.extraBody) body = { ...(body as object), ...o.extraBody };
  const res = await call(method, path, { ...o, body, query: o.query ?? spec.query });
  responses.push({ label: `${label} ${route}`, res });
  return res;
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

describe('route inventory', () => {
  test('every declared route is covered by the matrix (a new route must be added here)', () => {
    assert.deepEqual(declaredRoutes(), Object.keys(ROUTES).sort());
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
  });
});
