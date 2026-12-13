// AC1: join by QR or directory, authenticate, land in the selected gym only.
// AC3: join tokens are opaque, rotatable and never expose internal ids.
import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import { JOIN_TOKEN_PATTERN } from '../../src/domain/onboarding.ts';
import { GYM_A, GYM_B, U } from '../helpers/db.ts';
import {
  APP_ORIGIN, auditFor, createUser, freshDatabase, harness, ISSUER, mintJwt, registerIdentity, SLUG_A, SLUG_B, UUID_RE,
} from '../helpers/onboarding.ts';

const pool = await freshDatabase();
const { call, rotate } = harness(pool);

describe('QR join (happy path)', () => {
  test('anonymous preview -> authenticate -> join -> land in that gym only', async () => {
    const token = await rotate(U.ownerA, SLUG_A);

    const preview = await call('POST', '/api/join/preview', { body: { token } });
    assert.equal(preview.status, 200);
    const pv = preview.body as { gym: { slug: string; name: string; theme: { primaryColor: string } }; via: string };
    assert.equal(pv.gym.slug, SLUG_A);
    assert.equal(pv.gym.name, 'Kira Iron House');
    assert.equal(pv.gym.theme.primaryColor, '#10B981');
    assert.doesNotMatch(JSON.stringify(preview.body), UUID_RE, 'preview exposes no internal id');

    // Joining requires a verified Neon Auth session.
    assert.equal((await call('POST', '/api/join', { body: { via: 'qr', token } })).status, 401);

    const joiner = await createUser(pool);
    const joined = await call('POST', '/api/join', { as: joiner, body: { via: 'qr', token } });
    assert.equal(joined.status, 201, JSON.stringify(joined.body));
    assert.deepEqual(
      { outcome: (joined.body as { outcome: string }).outcome, role: (joined.body as { role: string }).role, selector: (joined.body as { selector: string }).selector },
      { outcome: 'joined', role: 'member', selector: SLUG_A },
    );
    assert.doesNotMatch(JSON.stringify(joined.body), UUID_RE);

    // Server-side truth: exactly one active member row, in gym A.
    const ms = await pool.query('select gym_id, role, status from public.gym_memberships where user_id = $1', [joiner]);
    assert.deepEqual(ms.rows, [{ gym_id: GYM_A, role: 'member', status: 'active' }]);

    const home = await call('GET', '/api/me/gym', { as: joiner });
    assert.equal(home.status, 200);
    const h = home.body as { gym: { slug: string; houseRules: string[] }; role: string; subscription: { status: string }; onboarding: { landing: string; steps: { key: string; done: boolean }[] } };
    assert.equal(h.gym.slug, SLUG_A);
    assert.equal(h.role, 'member');
    assert.equal(h.subscription.status, 'none');
    assert.equal(h.onboarding.landing, 'member_home');
    assert.deepEqual(h.onboarding.steps.map((s) => s.key), ['profile', 'device', 'subscription']);
    assert.ok(h.gym.houseRules.includes('Wipe equipment after use'));

    const mine = await call('GET', '/api/me/gyms', { as: joiner });
    assert.deepEqual((mine.body as { gyms: { slug: string }[] }).gyms.map((g) => g.slug), [SLUG_A]);

    // Selecting the other gym after joining A is denied.
    assert.equal((await call('GET', '/api/me/gym', { as: joiner, gym: SLUG_B })).status, 403);

    const events = (await auditFor(pool, joiner)).map((e) => `${e.action}:${e.result}`);
    assert.ok(events.includes('onboarding.joined:success'));
  });

  test('joining again is idempotent; a pending invitation is accepted with its role', async () => {
    const token = await rotate(U.ownerB, SLUG_B);
    const invitee = await createUser(pool, 'invitee');
    await registerIdentity(pool, invitee);
    await pool.query(`insert into public.gym_memberships (gym_id, user_id, role, status) values ($1, $2, 'trainer', 'invited')`, [GYM_B, invitee]);
    const accepted = await call('POST', '/api/join', { as: invitee, body: { via: 'qr', token } });
    assert.equal(accepted.status, 200);
    assert.equal((accepted.body as { outcome: string }).outcome, 'invitation_accepted');
    assert.equal((accepted.body as { role: string }).role, 'trainer');
    const again = await call('POST', '/api/join', { as: invitee, body: { via: 'qr', token } });
    assert.equal((again.body as { outcome: string }).outcome, 'already_member');
    const home = await call('GET', '/api/me/gym', { as: invitee });
    assert.equal((home.body as { onboarding: { landing: string } }).onboarding.landing, 'trainer_home');
  });

  test('suspended or ended members cannot re-join themselves', async () => {
    const token = await rotate(U.ownerB, SLUG_B);
    // Fixture "dual" has an ENDED membership in gym B.
    const res = await call('POST', '/api/join', { as: U.dual, body: { via: 'qr', token } });
    assert.equal(res.status, 403);
    assert.equal((res.body as { error: string }).error, 'membership_ended');
    const denied = (await auditFor(pool, U.dual)).find((e) => e.action === 'onboarding.join_denied');
    assert.equal(denied?.reason, 'membership_ended');
  });
});

describe('directory join', () => {
  test('search lists only listed gyms with public fields and their join mode', async () => {
    const res = await call('GET', '/api/directory', { query: { q: 'kampala' } });
    assert.equal(res.status, 200);
    const gyms = (res.body as { gyms: { slug: string; joinMode: string }[] }).gyms;
    assert.deepEqual(gyms.map((g) => [g.slug, g.joinMode]), [[SLUG_A, 'open'], [SLUG_B, 'qr_only']]);
    assert.doesNotMatch(JSON.stringify(res.body), UUID_RE);
    const ntinda = await call('GET', '/api/directory', { query: { q: 'ntinda' } });
    assert.deepEqual((ntinda.body as { gyms: { slug: string }[] }).gyms.map((g) => g.slug), [SLUG_B]);
    // LIKE wildcards are literal.
    const wild = await call('GET', '/api/directory', { query: { q: '%%' } });
    assert.deepEqual((wild.body as { gyms: unknown[] }).gyms, []);
  });

  test('open gym: directory join lands the member in that gym', async () => {
    const joiner = await createUser(pool);
    const res = await call('POST', '/api/join', { as: joiner, body: { via: 'directory', gym: SLUG_A } });
    assert.equal(res.status, 201);
    const home = await call('GET', '/api/me/gym', { as: joiner });
    assert.equal((home.body as { gym: { slug: string } }).gym.slug, SLUG_A);
  });

  test('QR-only gym rejects directory join (audited); unknown slug is indistinguishable', async () => {
    const joiner = await createUser(pool);
    for (const gym of [SLUG_B, 'no-such-gym']) {
      const res = await call('POST', '/api/join', { as: joiner, body: { via: 'directory', gym } });
      assert.equal(res.status, 403);
      assert.equal((res.body as { error: string }).error, 'directory_join_unavailable');
    }
    const ms = await pool.query('select 1 from public.gym_memberships where user_id = $1', [joiner]);
    assert.equal(ms.rowCount, 0);
    const reasons = (await auditFor(pool, joiner)).map((e) => `${e.action}:${e.reason}`);
    assert.deepEqual(reasons, ['onboarding.join_denied:directory_join_unavailable', 'onboarding.join_denied:directory_join_unavailable']);
  });
});

describe('authentication handoff', () => {
  test('only verified, non-anonymous, non-banned, unexpired Neon Auth sessions can join', async () => {
    const token = await rotate(U.ownerA, SLUG_A);
    const joiner = await createUser(pool);
    const bad = [
      mintJwt(joiner, {}, { foreignKey: true }),
      mintJwt(joiner, { iss: 'https://ep-other-branch.neonauth.invalid' }),
      mintJwt(joiner, { iss: undefined }),
      mintJwt(joiner, { exp: Math.floor(Date.now() / 1000) - 3600 }),
      mintJwt(joiner, { is_anonymous: true }),
      mintJwt(joiner, { banned: true }),
      mintJwt(joiner, { emailVerified: false }),
      mintJwt(joiner, { role: 'service_role' }),
      mintJwt(joiner, { aud: 'other' }),
      mintJwt('not-a-uuid'),
      'not.a.jwt',
    ];
    for (const jwt of bad) {
      const res = await call('POST', '/api/join', { token: jwt, body: { via: 'qr', token } });
      assert.equal(res.status, 401, jwt);
    }
    // There is no shared-secret path: an HS256 token is refused outright.
    const enc = (o: object) => Buffer.from(JSON.stringify(o)).toString('base64url');
    const hs256 = `${enc({ alg: 'HS256', typ: 'JWT' })}.${enc({ iss: ISSUER, aud: ISSUER, sub: joiner, role: 'authenticated', exp: Math.floor(Date.now() / 1000) + 600 })}.c2ln`;
    assert.equal((await call('GET', '/api/me/gyms', { token: hs256 })).status, 401);
    // A validly signed token for a user that Neon Auth does not know (never registered).
    const ghost = await call('POST', '/api/join', { as: '99999999-0000-4000-8000-000000000999', body: { via: 'qr', token } });
    assert.equal(ghost.status, 401);
    // ...or that Neon Auth has banned since the token was issued.
    const banned = await createUser(pool);
    await pool.query('update neon_auth."user" set banned = true where id = $1', [banned]);
    assert.equal((await call('POST', '/api/join', { as: banned, body: { via: 'qr', token } })).status, 401);
    // A real Neon Auth user is registered in auth.users (id only) on first join.
    assert.equal((await call('POST', '/api/join', { as: joiner, body: { via: 'qr', token } })).status, 201);
    const registered = await pool.query('select email from auth.users where id = $1', [joiner]);
    assert.deepEqual(registered.rows, [{ email: null }]);
  });

  test('an unverified email/password account can neither reach protected routes nor register an identity (pre-hijacking)', async () => {
    const token = await rotate(U.ownerA, SLUG_A);
    // Neon Auth issues emailVerified=false for an email/password sign-up nobody has proven.
    const squatter = await createUser(pool, 'squatter', { unverified: true, password: true });
    const unverified = mintJwt(squatter, { emailVerified: false });
    for (const [method, path, gym] of [['GET', '/api/me/gyms'], ['GET', '/api/me/gym', SLUG_A], ['POST', '/api/me/devices', SLUG_A]] as const) {
      assert.equal((await call(method, path, { token: unverified, gym, body: {} })).status, 401, path);
    }
    assert.equal((await call('POST', '/api/join', { token: unverified, body: { via: 'qr', token } })).status, 401);
    // Later the real owner verifies the address with an email code (Neon Auth flips emailVerified and the
    // token now says true), but the password credential the squatter planted is still on the account:
    // register_identity refuses it, so nobody gets a Gymplus identity through that account.
    await pool.query('update neon_auth."user" set "emailVerified" = true where id = $1', [squatter]);
    const res = await call('POST', '/api/join', { as: squatter, body: { via: 'qr', token } });
    assert.deepEqual([res.status, (res.body as { error: string }).error], [401, 'unauthenticated']);
    assert.equal((await pool.query('select 1 from auth.users where id = $1', [squatter])).rowCount, 0);
    assert.equal((await pool.query('select 1 from public.profiles where id = $1', [squatter])).rowCount, 0);
    // Unverified without a password is refused too (register_identity reads the current Neon Auth row).
    const pending = await createUser(pool, 'pending', { unverified: true });
    assert.equal((await pool.query<{ ok: boolean }>('select private.register_identity($1) as ok', [pending])).rows[0]!.ok, false);
  });

  test('an identity banned or deleted in Neon Auth AFTER registration can no longer join or accept an invitation', async () => {
    const tokenA = await rotate(U.ownerA, SLUG_A);
    const tokenB = await rotate(U.ownerB, SLUG_B);
    for (const change of ['update neon_auth."user" set banned = true where id = $1', 'delete from neon_auth."user" where id = $1']) {
      const user = await createUser(pool, 'later');
      assert.equal((await call('POST', '/api/join', { as: user, body: { via: 'qr', token: tokenA } })).status, 201);
      assert.equal((await pool.query('select 1 from auth.users where id = $1', [user])).rowCount, 1, 'registered');
      await pool.query(`insert into public.gym_memberships (gym_id, user_id, role, status) values ($1, $2, 'trainer', 'invited')`, [GYM_B, user]);
      await pool.query(change, [user]);
      // The token was issued before the change and is still within its 15 minutes.
      const res = await call('POST', '/api/join', { as: user, body: { via: 'qr', token: tokenB } });
      assert.deepEqual([res.status, (res.body as { error: string }).error], [401, 'unauthenticated'], change);
      const invite = await pool.query<{ status: string }>('select status from public.gym_memberships where gym_id = $1 and user_id = $2', [GYM_B, user]);
      assert.deepEqual(invite.rows, [{ status: 'invited' }], 'the invitation was not accepted');
      // Tenant isolation is untouched: still only the gym A membership is active.
      const active = await pool.query<{ gym_id: string }>(`select gym_id from public.gym_memberships where user_id = $1 and status = 'active'`, [user]);
      assert.deepEqual(active.rows, [{ gym_id: GYM_A }]);
    }
  });

  test('register_identity is service-only: request roles cannot call it or write auth.users', async () => {
    const user = await createUser(pool, 'svc');
    const c = await pool.connect();
    try {
      for (const role of ['anon', 'authenticated']) {
        await c.query('begin');
        await c.query(`set local role ${role}`);
        await assert.rejects(c.query('select private.register_identity($1)', [user]), /permission denied/, role);
        await c.query('rollback');
        await c.query('begin');
        await c.query(`set local role ${role}`);
        await assert.rejects(c.query('insert into auth.users (id) values ($1)', [user]), /permission denied/, role);
        await c.query('rollback');
      }
    } finally {
      c.release();
    }
  });
});

describe('join tokens: opaque and rotatable', () => {
  test('tokens are opaque, stored only as a digest and the QR URL keeps them out of server logs', async () => {
    const res = await call('POST', '/api/staff/join-tokens/rotate', { as: U.adminA, gym: SLUG_A });
    assert.equal(res.status, 201);
    const body = res.body as { token: string; join_url: string };
    assert.match(body.token, JOIN_TOKEN_PATTERN);
    assert.equal(body.join_url, `${APP_ORIGIN}/join#${body.token}`);
    for (const leak of [GYM_A, GYM_A.replace(/-/g, ''), SLUG_A, 'kira']) assert.ok(!body.token.toLowerCase().includes(leak));
    assert.doesNotMatch(JSON.stringify(res.body), UUID_RE);
    assert.equal(res.headers?.['cache-control'], 'no-store');

    const stored = await pool.query<{ token_hash: string }>(`select token_hash from public.gym_join_tokens where gym_id = $1 and status = 'active'`, [GYM_A]);
    assert.equal(stored.rowCount, 1);
    assert.notEqual(stored.rows[0]!.token_hash, body.token);
    const anywhere = await pool.query(
      `select 1 from public.gym_join_tokens t where t::text like $1
       union all select 1 from public.audit_events a where a::text like $1`,
      [`%${body.token.slice(4)}%`],
    );
    assert.equal(anywhere.rowCount, 0, 'plaintext token is not persisted anywhere');

    // Two consecutive tokens share nothing but the prefix.
    const second = await rotate(U.adminA, SLUG_A);
    assert.notEqual(second, body.token);
  });

  test('rotation invalidates the previous token immediately; revoke closes QR join', async () => {
    const old = await rotate(U.ownerA, SLUG_A);
    const current = await rotate(U.ownerA, SLUG_A);
    const joiner = await createUser(pool);

    const stale = await call('POST', '/api/join', { as: joiner, body: { via: 'qr', token: old }, ip: '10.9.0.1' });
    assert.equal(stale.status, 404);
    assert.deepEqual(stale.body, { error: 'invalid_join_token' });
    const previewStale = await call('POST', '/api/join/preview', { body: { token: old }, ip: '10.9.0.2' });
    assert.equal(previewStale.status, 404);

    // Unknown and malformed tokens give the same answer as rotated ones.
    for (const token of [`gpj_${'A'.repeat(43)}`, 'gpj_short', GYM_A]) {
      const res = await call('POST', '/api/join', { as: joiner, body: { via: 'qr', token }, ip: '10.9.0.3' });
      assert.deepEqual([res.status, res.body], [404, { error: 'invalid_join_token' }]);
    }

    const audits = (await auditFor(pool, joiner)).filter((e) => e.action === 'join_token.rejected');
    assert.deepEqual(audits.map((e) => e.reason), ['rotated', 'unknown', 'malformed', 'malformed']);
    assert.equal(audits[0]!.gym_id, GYM_A, 'a rotated token is attributed to its gym in the audit trail');

    assert.equal((await call('POST', '/api/join', { as: joiner, body: { via: 'qr', token: current }, ip: '10.9.0.4' })).status, 201);

    const revoke = await call('POST', '/api/staff/join-tokens/revoke', { as: U.ownerA, gym: SLUG_A });
    assert.deepEqual(revoke.body, { revoked: true });
    const other = await createUser(pool);
    assert.equal((await call('POST', '/api/join', { as: other, body: { via: 'qr', token: current }, ip: '10.9.0.5' })).status, 404);
    const list = await call('GET', '/api/staff/join-tokens', { as: U.ownerA, gym: SLUG_A });
    const statuses = (list.body as { tokens: { status: string }[] }).tokens.map((t) => t.status);
    assert.equal(statuses[0], 'revoked');
    assert.ok(!statuses.includes('active'));
    assert.doesNotMatch(JSON.stringify(list.body), UUID_RE);
    assert.doesNotMatch(JSON.stringify(list.body), /token_hash/);
  });

  test('expired tokens are rejected', async () => {
    const token = await rotate(U.ownerB, SLUG_B);
    await pool.query(`update public.gym_join_tokens set expires_at = now() - interval '1 minute' where gym_id = $1 and status = 'active'`, [GYM_B]);
    const joiner = await createUser(pool);
    const res = await call('POST', '/api/join', { as: joiner, body: { via: 'qr', token } });
    assert.equal(res.status, 404);
    assert.equal((await auditFor(pool, joiner)).find((e) => e.action === 'join_token.rejected')?.reason, 'expired');
  });

  test('only owners/admins of the selected gym can manage tokens', async () => {
    for (const [actor, gym] of [[U.memberA, SLUG_A], [U.staffA, SLUG_A], [U.ownerA, SLUG_B], [U.multi, SLUG_B]] as const) {
      const res = await call('POST', '/api/staff/join-tokens/rotate', { as: actor, gym });
      assert.equal(res.status, 403, `${actor} @ ${gym}`);
    }
    const denied = await auditFor(pool, U.staffA);
    assert.ok(denied.some((e) => e.action === 'join_token.manage_denied' && e.gym_id === GYM_A));
  });
});
