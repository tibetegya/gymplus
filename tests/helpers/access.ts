// Harness for W4 API tests: the W2 onboarding API (join, devices) and the W4
// access API mounted together on one per-file clone of the fixture database.
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import type pg from 'pg';
import { createAccessApi, mountApis, type AccessApi } from '../../src/server/access/api.ts';
import type { AccessLimits } from '../../src/server/access/rate-limit.ts';
import { SecretValue } from '../../src/server/env.ts';
import { combineVerifiers, createJwksVerifier } from '../../src/server/onboarding/auth.ts';
import type { ApiResponse } from '../../src/server/onboarding/api.ts';
import { APP_ORIGIN, createUser, harness, ISSUER, mintJwt, newDeviceSecret, TEST_JWKS, type CallOptions } from './onboarding.ts';

export const DESK_A = 'a5000000-0000-4000-8000-000000000001';
export const DESK_A_INACTIVE = 'a5000000-0000-4000-8000-000000000002';
export const DESK_B = 'b5000000-0000-4000-8000-000000000001';
export const PASS_KEY = new SecretValue('w4-test-only-pass-key-0123456789abcdef');

export const idemKey = (): string => randomBytes(16).toString('base64url');

export function accessHarness(pool: pg.Pool, options: { limits?: Partial<AccessLimits>; now?: () => Date; challengeTtlSeconds?: number } = {}) {
  const onboarding = harness(pool);
  const access: AccessApi = createAccessApi({
    pool,
    verifier: combineVerifiers({ jwks: createJwksVerifier({ issuer: ISSUER, fetchJwks: async () => TEST_JWKS }) }),
    appOrigin: APP_ORIGIN,
    passKey: PASS_KEY,
    limits: options.limits,
    now: options.now,
    challengeTtlSeconds: options.challengeTtlSeconds,
    onUnexpectedError: (error) => console.error('unexpected API error:', error),
  });
  const api = mountApis(onboarding.api, access);
  const call = (method: string, path: string, o: CallOptions = {}): Promise<ApiResponse> => {
    const headers: Record<string, string | undefined> = { ...o.headers };
    if (o.token) headers.authorization = `Bearer ${o.token}`;
    else if (o.as) headers.authorization = `Bearer ${mintJwt(o.as)}`;
    if (o.gym) headers['x-gymplus-gym'] = o.gym;
    if (o.device) headers['x-gymplus-device'] = o.device;
    return api({ method, path, headers, body: o.body, query: o.query, remoteAddress: o.ip ?? '10.1.0.1' });
  };

  /** Registers a device for `userId` in `slug`; the first device of a membership is trusted. */
  const trustedDevice = async (userId: string, slug: string): Promise<string> => {
    const secret = newDeviceSecret();
    const res = await call('POST', '/api/me/devices', { as: userId, gym: slug, body: { device_secret: secret } });
    assert.equal((res.body as { outcome: string }).outcome, 'trusted_first_device', JSON.stringify(res.body));
    return secret;
  };

  /**
   * A new member who joined `slug` by QR, named `fullName`, with a trusted
   * device and (unless `entitlement` is 'none') a subscription written the way
   * the server would (service-side; payments are out of W4 scope).
   */
  const member = async (
    slug: string, owner: string, entitlement: 'active' | 'expired' | 'none' = 'active', fullName = 'Grace Nakato Achieng',
  ): Promise<{ userId: string; device: string; membershipId: string }> => {
    const userId = await createUser(pool, 'w4');
    const token = await onboarding.rotate(owner, slug);
    assert.equal((await call('POST', '/api/join', { as: userId, body: { via: 'qr', token } })).status, 201);
    await pool.query(
      `insert into public.profiles (id, full_name, phone_e164) values ($1, $2, $3)
       on conflict (id) do update set full_name = excluded.full_name, phone_e164 = excluded.phone_e164`,
      [userId, fullName, '+256700009999'],
    );
    const { rows } = await pool.query<{ id: string; gym_id: string }>(
      'select m.id, m.gym_id from public.gym_memberships m join public.gyms g on g.id = m.gym_id where m.user_id = $1 and g.slug = $2',
      [userId, slug],
    );
    const { id: membershipId, gym_id: gymId } = rows[0]!;
    if (entitlement === 'active') {
      await pool.query(
        `insert into public.subscriptions (gym_id, membership_id, plan_code, status, starts_on, expires_on)
         values ($1, $2, 'monthly', 'active', current_date - 3, current_date + 27)`,
        [gymId, membershipId],
      );
    } else if (entitlement === 'expired') {
      await pool.query(
        `insert into public.subscriptions (gym_id, membership_id, plan_code, status, starts_on, expires_on)
         values ($1, $2, 'monthly', 'expired', current_date - 40, current_date - 10)`,
        [gymId, membershipId],
      );
    }
    return { userId, device: await trustedDevice(userId, slug), membershipId };
  };

  /** Receptionist tablet: asks for a fresh QR challenge for `desk`. */
  const challenge = async (staff: string, staffDevice: string, slug: string, desk: string): Promise<string> => {
    const res = await call('POST', '/api/reception/challenges', { as: staff, gym: slug, device: staffDevice, body: { desk_ref: desk } });
    assert.equal(res.status, 201, JSON.stringify(res.body));
    return (res.body as { challenge: string }).challenge;
  };

  const checkIn = (userId: string, device: string | undefined, scanned: string, key = idemKey(), extra: CallOptions = {}) =>
    call('POST', '/api/access/check-in', { as: userId, device, body: { challenge: scanned, idempotency_key: key }, ...extra });

  return { api, access, call, trustedDevice, member, challenge, checkIn, rotate: onboarding.rotate };
}
