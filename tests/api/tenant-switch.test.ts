// AC5: the client cannot switch tenants by changing request parameters
// (selector header, body fields, query string, tokens or forged identities).
// AC2: two fixture gyms return distinct themes and nothing of each other.
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { describe, test } from 'node:test';
import { toNodeHandler } from '../../src/server/onboarding/node-http.ts';
import { GYM_A, GYM_B, M, U } from '../helpers/db.ts';
import { auditFor, createUser, freshDatabase, harness, mintJwt, SLUG_A, SLUG_B, UUID_RE } from '../helpers/onboarding.ts';

const pool = await freshDatabase();
const { api, call, rotate } = harness(pool);

type Home = {
  gym: { slug: string; name: string; theme: { primaryColor: string; accentColor: string; logoUrl: string | null }; houseRules: string[] };
  role: string;
  subscription: { status: string; grantsAccess: boolean };
  onboarding: { landing: string; steps: { key: string }[] };
};

describe('distinct themes, no cross-tenant configuration (AC2)', () => {
  test('gym A and gym B members each receive only their own theme, rules and subscription', async () => {
    const a = (await call('GET', '/api/me/gym', { as: U.memberA })).body as Home;
    const b = (await call('GET', '/api/me/gym', { as: U.memberB })).body as Home;
    assert.deepEqual(a.gym.theme, { primaryColor: '#10B981', accentColor: '#064E3B', logoUrl: 'https://cdn.gymplus.invalid/kira-iron-house/logo.png' });
    assert.deepEqual(b.gym.theme, { primaryColor: '#2563EB', accentColor: '#F59E0B', logoUrl: 'https://cdn.gymplus.invalid/ntinda-strength-lab/logo.png' });
    assert.notDeepEqual(a.gym.theme, b.gym.theme);
    assert.deepEqual([a.subscription.status, a.subscription.grantsAccess], ['active', true]);
    assert.deepEqual([b.subscription.status, b.subscription.grantsAccess], ['active', true]);

    const textA = JSON.stringify(a);
    const textB = JSON.stringify(b);
    for (const marker of [SLUG_B, 'Ntinda', '#2563EB', '#F59E0B', 'Closed-toe shoes only']) assert.ok(!textA.includes(marker), `A leaked ${marker}`);
    for (const marker of [SLUG_A, 'Kira', '#10B981', '#064E3B', 'Wipe equipment after use']) assert.ok(!textB.includes(marker), `B leaked ${marker}`);
    for (const text of [textA, textB]) {
      assert.doesNotMatch(text, UUID_RE, 'no internal ids in the member home payload');
      assert.doesNotMatch(text, /fixture\.invalid|\+2567|Fixture /, 'no other people’s data');
    }
  });

  test('a lapsed member sees their own expired state, not someone else’s entitlement', async () => {
    const lapsed = (await call('GET', '/api/me/gym', { as: U.expiredA })).body as Home;
    assert.deepEqual([lapsed.subscription.status, lapsed.subscription.grantsAccess], ['expired', false]);
  });

  test('role-aware landing: member, trainer, staff console with owner-only QR step', async () => {
    const owner = (await call('GET', '/api/me/gym', { as: U.ownerA })).body as Home;
    assert.equal(owner.onboarding.landing, 'staff_console');
    assert.deepEqual(owner.onboarding.steps.map((s) => s.key), ['profile', 'device', 'join_qr']);
    const staff = (await call('GET', '/api/me/gym', { as: U.staffA })).body as Home;
    assert.deepEqual(staff.onboarding.steps.map((s) => s.key), ['profile', 'device']);
    const trainer = (await call('GET', '/api/me/gym', { as: U.multi, gym: SLUG_B })).body as Home;
    assert.equal(trainer.onboarding.landing, 'trainer_home');
  });
});

describe('tenant switching by request parameters is impossible (AC5)', () => {
  test('selecting another gym via the selector header is denied and audited', async () => {
    const res = await call('GET', '/api/me/gym', { as: U.memberA, gym: SLUG_B });
    assert.deepEqual([res.status, res.body], [403, { error: 'not_a_member_of_requested_gym' }]);
    // A non-existent gym looks exactly the same (no enumeration).
    const ghost = await call('GET', '/api/me/gym', { as: U.memberA, gym: 'ghost-gym' });
    assert.deepEqual([ghost.status, ghost.body], [403, { error: 'not_a_member_of_requested_gym' }]);
    // Internal ids are not selectors: gym B's uuid matches no slug and is denied the same way.
    assert.equal((await call('GET', '/api/me/gym', { as: U.memberA, gym: GYM_B })).status, 403);
    assert.equal((await call('GET', '/api/me/gym', { as: U.memberA, gym: 'Not A Slug!' })).status, 400);
    const denied = (await auditFor(pool, U.memberA)).filter((e) => e.action === 'tenant.access_denied');
    assert.deepEqual(denied.map((e) => e.metadata.requested_gym), [SLUG_B, 'ghost-gym', GYM_B]);
    assert.ok(denied.every((e) => e.gym_id === null), 'denials are not attributed to the probed gym');
  });

  test('ended membership cannot be selected; a multi-gym user must choose and gets exactly that gym', async () => {
    assert.equal((await call('GET', '/api/me/gym', { as: U.dual, gym: SLUG_B })).status, 403);
    const ambiguous = await call('GET', '/api/me/gym', { as: U.multi });
    assert.deepEqual([ambiguous.status, ambiguous.body], [409, { error: 'select_gym' }]);
    const a = (await call('GET', '/api/me/gym', { as: U.multi, gym: SLUG_A })).body as Home;
    const b = (await call('GET', '/api/me/gym', { as: U.multi, gym: SLUG_B })).body as Home;
    assert.deepEqual([a.gym.slug, a.role], [SLUG_A, 'member']);
    assert.deepEqual([b.gym.slug, b.role], [SLUG_B, 'trainer']);
  });

  test('query-string tenant ids are ignored; the scope comes from membership', async () => {
    const res = await call('GET', '/api/me/gym', { as: U.memberA, query: { gym_id: GYM_B, gym: SLUG_B, membership_id: M.memberB } });
    assert.equal((res.body as Home).gym.slug, SLUG_A);
  });

  test('tenant/identity fields in request bodies are rejected outright', async () => {
    const token = await rotate(U.ownerA, SLUG_A);
    const joiner = await createUser(pool);
    const attempts: Record<string, unknown>[] = [
      { via: 'qr', token, gym_id: GYM_B },
      { via: 'qr', token, membership_id: M.memberB },
      { via: 'qr', token, user_id: U.memberB },
      { via: 'qr', token, role: 'owner' },
      { via: 'qr', token, gym: SLUG_B },
      { via: 'directory', gym: SLUG_A, token },
    ];
    for (const body of attempts) {
      const res = await call('POST', '/api/join', { as: joiner, body });
      assert.equal(res.status, 400, JSON.stringify(body));
    }
    assert.equal((await pool.query('select 1 from public.gym_memberships where user_id = $1', [joiner])).rowCount, 0);

    // The token alone decides the gym, whatever the selector header says.
    const res = await call('POST', '/api/join', { as: joiner, gym: SLUG_B, body: { via: 'qr', token } });
    assert.equal(res.status, 201);
    const rows = await pool.query('select gym_id, role from public.gym_memberships where user_id = $1', [joiner]);
    assert.deepEqual(rows.rows, [{ gym_id: GYM_A, role: 'member' }]);
  });

  test('the identity is the verified token subject only; forged or swapped subjects fail', async () => {
    // Re-signing a token with another sub requires the secret.
    const genuine = mintJwt(U.memberA);
    const [h, , s] = genuine.split('.');
    const forgedPayload = Buffer.from(JSON.stringify({ sub: U.ownerB, aud: 'authenticated', role: 'authenticated', exp: Math.floor(Date.now() / 1000) + 600 })).toString('base64url');
    const forged = await call('GET', '/api/me/gym', { token: `${h}.${forgedPayload}.${s}` });
    assert.equal(forged.status, 401);
    // Claims other than sub (e.g. a gym or role claim) never change scope.
    const withClaims = await call('GET', '/api/me/gym', { token: mintJwt(U.memberA, { gym_id: GYM_B, app_metadata: { gym: SLUG_B, role: 'owner' } }) });
    const home = withClaims.body as Home;
    assert.deepEqual([home.gym.slug, home.role], [SLUG_A, 'member']);
  });

  test('admin of gym A cannot rotate, list or recover in gym B by switching the selector', async () => {
    for (const [method, path] of [['POST', '/api/staff/join-tokens/rotate'], ['GET', '/api/staff/join-tokens'], ['GET', '/api/staff/devices/pending']] as const) {
      const res = await call(method, path, { as: U.adminA, gym: SLUG_B });
      assert.equal(res.status, 403, path);
    }
  });

  test('over real HTTP: spoofed forwarding headers and query params do not change scope or identity', async () => {
    const server = createServer(toNodeHandler(api));
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const { port } = server.address() as AddressInfo;
    try {
      const res = await fetch(`http://127.0.0.1:${port}/api/me/gym?gym_id=${GYM_B}`, {
        headers: { authorization: `Bearer ${mintJwt(U.memberB)}`, 'x-forwarded-for': '1.2.3.4', 'x-user-id': U.ownerA },
      });
      assert.equal(res.status, 200);
      assert.equal(res.headers.get('cache-control'), 'no-store');
      const body = (await res.json()) as Home;
      assert.deepEqual([body.gym.slug, body.role], [SLUG_B, 'member']);
      const bad = await fetch(`http://127.0.0.1:${port}/api/join`, { method: 'POST', body: '{not json', headers: { authorization: `Bearer ${mintJwt(U.memberB)}` } });
      assert.deepEqual([bad.status, await bad.json()], [400, { error: 'invalid_body' }]);
    } finally {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  test('unauthenticated member/staff endpoints return 401 and nothing else', async () => {
    for (const [method, path] of [
      ['GET', '/api/me/gym'], ['GET', '/api/me/gyms'], ['POST', '/api/me/devices'], ['POST', '/api/me/devices/verify'],
      ['GET', '/api/staff/devices/pending'], ['POST', '/api/staff/join-tokens/rotate'],
    ] as const) {
      const res = await call(method, path, { gym: SLUG_A });
      assert.deepEqual([res.status, res.body], [401, { error: 'unauthenticated' }], path);
    }
  });
});
