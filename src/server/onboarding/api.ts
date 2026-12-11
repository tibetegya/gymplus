// SERVER-ONLY. Framework-agnostic HTTP surface for W2 onboarding. Any server
// (Next.js route handlers, node:http — see node-http.ts) passes a plain
// ApiRequest and sends back the ApiResponse.
//
// Authorization rules enforced here:
//   * identity = verified Supabase access token `sub` only;
//   * tenant = W1 membership resolution; the `x-gymplus-gym` header (slug) is
//     only a selector among the caller's own active memberships;
//   * request bodies are strictly validated: tenant/identity fields such as
//     gym_id, membership_id, user_id or role are rejected, never honoured.
import type { Pool } from 'pg';
import {
  DEVICE_HEADER, DEVICE_SECRET_PATTERN, GYM_SELECTOR_HEADER, GYM_SLUG_PATTERN, joinUrl, normalizePairingCode,
} from '../../domain/onboarding.ts';
import { TenantAccessError } from '../tenant-scope.ts';
import type { AuthVerifier } from './auth.ts';
import { audit, OnboardingError, withService, withUserRead } from './common.ts';
import {
  approveReplacementFromTrustedDevice,
  listMyDevices,
  listPendingDevices,
  registerDevice,
  staffRecoverDevice,
  verifyDevice,
} from './devices.ts';
import { directoryGymBySlug, resolveScopeBySlug, searchDirectory, type ResolvedScope } from './gyms.ts';
import { listMyGyms, loadGymHome } from './home.ts';
import { InvalidJoinTokenError, joinGym, previewJoinToken, type JoinRequest } from './join.ts';
import { revokeJoinToken, rotateJoinToken } from './join-tokens.ts';
import { assertNotLockedOut, DEFAULT_RATE_LIMITS, enforceRateLimit, recordLockoutFailure, type RateLimits } from './rate-limit.ts';

export interface ApiRequest {
  method: string;
  path: string;
  query?: Record<string, string | undefined>;
  /** Lower-case header names. */
  headers: Record<string, string | undefined>;
  body?: unknown;
  /** Socket peer address (node:http). Only meaningful without a proxy; see OnboardingApiDeps.clientAddress. */
  remoteAddress?: string;
}

export interface ApiResponse {
  status: number;
  body: unknown;
  headers?: Record<string, string>;
}

export interface OnboardingApiDeps {
  pool: Pool;
  verifier: AuthVerifier;
  /** Public PWA origin used to build QR join URLs. */
  appOrigin: string;
  limits?: Partial<RateLimits>;
  /** Receives unexpected (500) errors for server-side logging; never sent to the client. */
  onUnexpectedError?: (error: unknown) => void;
  /**
   * Returns the real client address as established by the deployment's
   * trusted edge (e.g. the right-most X-Forwarded-For entry appended by YOUR
   * proxy). Defaults to the socket peer address. When it yields nothing the
   * request fails closed (500 client_address_unavailable) instead of sharing
   * one global rate-limit bucket. Never read a client-controlled header here
   * unless your proxy overwrites it.
   */
  clientAddress?: (req: ApiRequest) => string | undefined;
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

type FieldSpec = Record<string, (v: unknown) => boolean>;

const isString = (max: number) => (v: unknown) => typeof v === 'string' && v.length > 0 && v.length <= max;

/** Strict body parsing: unknown fields (e.g. gym_id) are rejected, not ignored. */
export function parseBody(body: unknown, required: FieldSpec, optional: FieldSpec = {}): Record<string, unknown> {
  if (body === undefined || body === null) body = {};
  if (typeof body !== 'object' || Array.isArray(body)) throw new OnboardingError(400, 'invalid_body');
  const input = body as Record<string, unknown>;
  for (const key of Object.keys(input)) {
    if (!(key in required) && !(key in optional)) throw new OnboardingError(400, 'unexpected_field', { field: key.slice(0, 40) });
  }
  for (const [key, ok] of Object.entries(required)) {
    if (!ok(input[key])) throw new OnboardingError(400, 'invalid_field', { field: key });
  }
  for (const [key, ok] of Object.entries(optional)) {
    if (input[key] !== undefined && input[key] !== null && !ok(input[key])) throw new OnboardingError(400, 'invalid_field', { field: key });
  }
  return input;
}

export const json = (status: number, body: unknown, headers?: Record<string, string>): ApiResponse => ({ status, body, headers });

export function errorResponse(error: unknown): ApiResponse {
  if (error instanceof OnboardingError) {
    const headers: Record<string, string> = {};
    if (typeof error.details.retry_after_seconds === 'number') headers['retry-after'] = String(error.details.retry_after_seconds);
    return json(error.status, { error: error.code, ...error.details }, headers);
  }
  if (error instanceof TenantAccessError) {
    if (error.reason === 'unauthenticated') return json(401, { error: 'unauthenticated' });
    if (error.reason === 'ambiguous_tenant') return json(409, { error: 'select_gym' });
    return json(403, { error: error.reason });
  }
  // Never echo internal error text (could carry SQL, ids or secrets).
  return json(500, { error: 'internal_error' });
}

export function createOnboardingApi(deps: OnboardingApiDeps): (req: ApiRequest) => Promise<ApiResponse> {
  const { pool } = deps;
  const limits: RateLimits = { ...DEFAULT_RATE_LIMITS, ...deps.limits };

  async function authenticate(req: ApiRequest): Promise<string> {
    const header = req.headers.authorization ?? '';
    const match = /^Bearer\s+(\S+)$/i.exec(header);
    const user = match ? await deps.verifier.verify(match[1]!) : null;
    if (!user) throw new OnboardingError(401, 'unauthenticated');
    return user.userId;
  }

  const selector = (req: ApiRequest): string | null => {
    const raw = req.headers[GYM_SELECTOR_HEADER]?.trim();
    if (!raw) return null;
    if (!GYM_SLUG_PATTERN.test(raw) || raw.length > 80) throw new OnboardingError(400, 'invalid_gym_selector');
    return raw;
  };

  const scopeFor = (req: ApiRequest, userId: string): Promise<ResolvedScope> => resolveScopeBySlug(pool, userId, selector(req));
  const ip = (req: ApiRequest): string => {
    const address = (deps.clientAddress ?? ((r: ApiRequest) => r.remoteAddress))(req)?.trim();
    if (!address) throw new OnboardingError(500, 'client_address_unavailable');
    return address;
  };

  async function rejectedToken(error: InvalidJoinTokenError, req: ApiRequest, userId: string | null, stage: string): Promise<void> {
    if (stage === 'preview') {
      await audit(pool, { gymId: error.gymId, actorUserId: userId, action: 'join_token.rejected', result: 'denied', reason: error.rejection, metadata: { stage } });
    }
    await recordLockoutFailure(pool, limits, 'invalid_token_ip', ip(req), userId);
  }

  type Handler = (req: ApiRequest) => Promise<ApiResponse>;
  const routes: Record<string, Handler> = {
    // ---- anonymous: discovery -------------------------------------------------
    'GET /api/directory': async (req) => {
      await enforceRateLimit(pool, limits, 'directory_ip', ip(req));
      const q = (req.query?.q ?? '').trim();
      if (q.length < 2 || q.length > 60) throw new OnboardingError(400, 'invalid_field', { field: 'q' });
      return json(200, { gyms: await withService(pool, (c) => searchDirectory(c, q)) });
    },
    'POST /api/join/preview': async (req) => {
      await enforceRateLimit(pool, limits, 'preview_ip', ip(req));
      const body = parseBody(req.body, {}, { token: isString(200), gym: isString(80) });
      if (typeof body.token === 'string') {
        await assertNotLockedOut(pool, limits, 'invalid_token_ip', ip(req));
        try {
          return json(200, { gym: await previewJoinToken(pool, body.token), via: 'qr' });
        } catch (error) {
          if (error instanceof InvalidJoinTokenError) await rejectedToken(error, req, null, 'preview');
          throw error;
        }
      }
      if (typeof body.gym === 'string') {
        const listed = await withService(pool, (c) => directoryGymBySlug(c, body.gym));
        if (!listed) throw new OnboardingError(404, 'gym_not_listed');
        const { gymId: _internal, ...gym } = listed;
        void _internal;
        return json(200, { gym, via: 'directory' });
      }
      throw new OnboardingError(400, 'invalid_field', { field: 'token' });
    },

    // ---- authenticated: join ----------------------------------------------------
    'POST /api/join': async (req) => {
      const userId = await authenticate(req);
      await enforceRateLimit(pool, limits, 'join_user', userId, userId);
      await enforceRateLimit(pool, limits, 'join_ip', ip(req), userId);
      const body = parseBody(req.body, { via: (v) => v === 'qr' || v === 'directory' }, { token: isString(200), gym: isString(80) });
      let request: JoinRequest;
      if (body.via === 'qr') {
        if (typeof body.token !== 'string' || body.gym !== undefined) throw new OnboardingError(400, 'invalid_field', { field: 'token' });
        await assertNotLockedOut(pool, limits, 'invalid_token_ip', ip(req));
        request = { via: 'qr', token: body.token };
      } else {
        if (typeof body.gym !== 'string' || body.token !== undefined) throw new OnboardingError(400, 'invalid_field', { field: 'gym' });
        request = { via: 'directory', gym: body.gym };
      }
      try {
        const result = await joinGym(pool, userId, request);
        return json(result.outcome === 'joined' ? 201 : 200, {
          outcome: result.outcome,
          gym: result.gym,
          role: result.role,
          // The PWA sends this back as the x-gymplus-gym selector.
          selector: result.gym.slug,
        });
      } catch (error) {
        if (error instanceof InvalidJoinTokenError) await rejectedToken(error, req, userId, 'join');
        throw error;
      }
    },

    // ---- authenticated: member ---------------------------------------------------
    'GET /api/me/gyms': async (req) => {
      const userId = await authenticate(req);
      return json(200, { gyms: await listMyGyms(pool, userId) });
    },
    'GET /api/me/gym': async (req) => {
      const userId = await authenticate(req);
      const scope = await scopeFor(req, userId);
      return json(200, await loadGymHome(pool, userId, scope, req.headers[DEVICE_HEADER]));
    },
    'POST /api/me/devices': async (req) => {
      const userId = await authenticate(req);
      await enforceRateLimit(pool, limits, 'device_user', userId, userId);
      const body = parseBody(req.body, { device_secret: (v) => typeof v === 'string' && DEVICE_SECRET_PATTERN.test(v) }, { label: isString(80) });
      const scope = await scopeFor(req, userId);
      const result = await registerDevice(pool, userId, scope, {
        secret: body.device_secret as string,
        label: typeof body.label === 'string' ? body.label : null,
      });
      return json(result.outcome === 'trusted_first_device' || result.outcome === 'pending_approval' ? 201 : 200, result);
    },
    'POST /api/me/devices/verify': async (req) => {
      const userId = await authenticate(req);
      await enforceRateLimit(pool, limits, 'device_user', userId, userId);
      parseBody(req.body, {});
      const scope = await scopeFor(req, userId);
      const device = await verifyDevice(pool, userId, scope, req.headers[DEVICE_HEADER]);
      return json(device.state === 'trusted' ? 200 : 403, device.state === 'trusted' ? { device } : { error: 'device_not_trusted', device });
    },
    'POST /api/me/devices/approve-replacement': async (req) => {
      const userId = await authenticate(req);
      await enforceRateLimit(pool, limits, 'device_user', userId, userId);
      // The pairing code shown on the NEW device binds this approval to that device only.
      const body = parseBody(req.body, { pairing_code: (v) => normalizePairingCode(v) !== null });
      const scope = await scopeFor(req, userId);
      const result = await approveReplacementFromTrustedDevice(pool, userId, scope, req.headers[DEVICE_HEADER], body.pairing_code as string);
      return json(200, { outcome: 'replaced', approved_label: result.approvedLabel });
    },
    'GET /api/me/devices': async (req) => {
      const userId = await authenticate(req);
      const scope = await scopeFor(req, userId);
      return json(200, { devices: await listMyDevices(pool, userId, scope, req.headers[DEVICE_HEADER]) });
    },

    // ---- authenticated: staff ------------------------------------------------------
    'GET /api/staff/devices/pending': async (req) => {
      const userId = await authenticate(req);
      const scope = await scopeFor(req, userId);
      return json(200, { devices: await listPendingDevices(pool, userId, scope) });
    },
    'POST /api/staff/devices/recover': async (req) => {
      const userId = await authenticate(req);
      await enforceRateLimit(pool, limits, 'staff_recovery_user', userId, userId);
      const body = parseBody(
        req.body,
        {
          device_ref: (v) => typeof v === 'string' && UUID.test(v),
          pairing_code: (v) => normalizePairingCode(v) !== null,
          identity_verified_in_person: (v) => v === true,
        },
        { override_reason: (v) => typeof v === 'string' && v.trim().length >= 3 && v.length <= 200 },
      );
      const scope = await scopeFor(req, userId);
      await staffRecoverDevice(pool, userId, scope, {
        deviceRef: (body.device_ref as string).toLowerCase(),
        pairingCode: body.pairing_code as string,
        overrideReason: typeof body.override_reason === 'string' ? body.override_reason.trim() : null,
      });
      return json(200, { outcome: 'recovered' });
    },
    'GET /api/staff/join-tokens': async (req) => {
      const userId = await authenticate(req);
      const scope = await requireAdmin(req, userId);
      const tokens = await withUserRead(pool, userId, async (c) =>
        (
          await c.query<{ status: string; created_at: Date; rotated_at: Date | null; revoked_at: Date | null; expires_at: Date | null }>(
            `select status, created_at, rotated_at, revoked_at, expires_at from public.gym_join_tokens
              where gym_id = $1 order by created_at desc limit 20`,
            [scope.gymId],
          )
        ).rows,
      );
      return json(200, { tokens });
    },
    'POST /api/staff/join-tokens/rotate': async (req) => {
      const userId = await authenticate(req);
      const body = parseBody(req.body, {}, { expires_in_days: (v) => Number.isInteger(v) && (v as number) >= 1 && (v as number) <= 365 });
      const scope = await requireAdmin(req, userId);
      await enforceRateLimit(pool, limits, 'token_admin_user', userId, userId);
      const expiresAt = typeof body.expires_in_days === 'number' ? new Date(Date.now() + body.expires_in_days * 86_400_000) : null;
      const issued = await withService(pool, (c) => rotateJoinToken(c, scope.gymId, userId, expiresAt));
      await audit(pool, { gymId: scope.gymId, actorUserId: userId, action: 'join_token.rotated', result: 'success' });
      return json(201, {
        token: issued.token,
        join_url: joinUrl(deps.appOrigin, issued.token),
        created_at: issued.createdAt,
        expires_at: issued.expiresAt,
      }, { 'cache-control': 'no-store' });
    },
    'POST /api/staff/join-tokens/revoke': async (req) => {
      const userId = await authenticate(req);
      parseBody(req.body, {});
      const scope = await requireAdmin(req, userId);
      await enforceRateLimit(pool, limits, 'token_admin_user', userId, userId);
      const revoked = await withService(pool, (c) => revokeJoinToken(c, scope.gymId));
      await audit(pool, { gymId: scope.gymId, actorUserId: userId, action: 'join_token.revoked', result: 'success', metadata: { had_active: revoked } });
      return json(200, { revoked });
    },
  };

  async function requireAdmin(req: ApiRequest, userId: string): Promise<ResolvedScope> {
    const scope = await scopeFor(req, userId);
    if (scope.role !== 'owner' && scope.role !== 'admin') {
      await audit(pool, { gymId: scope.gymId, actorUserId: userId, action: 'join_token.manage_denied', result: 'denied', reason: 'forbidden_role' });
      throw new OnboardingError(403, 'forbidden_role');
    }
    return scope;
  }

  return async (req) => {
    const handler = routes[`${req.method.toUpperCase()} ${req.path}`];
    if (!handler) return json(404, { error: 'not_found' });
    try {
      const res = await handler(req);
      return { ...res, headers: { 'cache-control': 'no-store', ...res.headers } };
    } catch (error) {
      const res = errorResponse(error);
      if (res.status === 500) deps.onUnexpectedError?.(error);
      return { ...res, headers: { 'cache-control': 'no-store', ...res.headers } };
    }
  };
}
