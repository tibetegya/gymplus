// SERVER-ONLY. W4 HTTP surface: reception desks and QR challenges (staff
// tablet), member check-in, the receptionist feed and the member live pass.
// Same request/response contract as the W2 onboarding API, so both mount side
// by side (see mountApis) in Next.js route handlers or node:http.
//
// Authorization rules enforced here:
//   * identity = verified Supabase access token `sub` (W2 AuthVerifier);
//   * tenant = W1/W2 membership resolution; for check-in the CHALLENGE names
//     the gym and the decision function refuses any other tenant;
//   * tablet routes need an owner/admin/staff membership AND a trusted W2
//     device; check-in needs the member's trusted W2 device;
//   * bodies are strictly validated: identity/tenant fields are rejected.
import type { IncomingMessage } from 'node:http';
import type { Pool } from 'pg';
import {
  ACCESS_MEMBER_COPY,
  CHALLENGE_TTL_RANGE,
  CHALLENGE_TTL_SECONDS,
  challengeUrl,
  CHECK_IN_IDEMPOTENCY_KEY_PATTERN,
  nextActionFor,
  parseScannedChallenge,
  type CheckInResult,
} from '../../domain/access.ts';
import { DEVICE_HEADER, GYM_SELECTOR_HEADER, GYM_SLUG_PATTERN, type DeviceTrustState } from '../../domain/onboarding.ts';
import { STAFF_ROLES } from '../../domain/states.ts';
import type { SecretValue } from '../env.ts';
import { TenantAccessError } from '../tenant-scope.ts';
import type { ApiRequest, ApiResponse } from '../onboarding/api.ts';
import type { AuthVerifier } from '../onboarding/auth.ts';
import { audit, OnboardingError } from '../onboarding/common.ts';
import { deviceTrustState } from '../onboarding/devices.ts';
import { resolveScopeBySlug, type ResolvedScope } from '../onboarding/gyms.ts';
import { createDesk, issueChallenge, listDesks } from './challenges.ts';
import { checkIn } from './check-in.ts';
import { listReceptionEvents, serveReceptionStream, type ReceptionFeed, type StreamOptions } from './feed.ts';
import { loadLivePass } from './pass.ts';
import {
  assertAccessNotLockedOut, DEFAULT_ACCESS_LIMITS, enforceAccessLimit, recordAccessFailure, type AccessLimits,
} from './rate-limit.ts';

/** The one node:http route of the access API (served by streamHandler, not by the request handler). */
export const RECEPTION_STREAM_ROUTE = 'GET /api/reception/stream';

export interface AccessApiDeps {
  pool: Pool;
  verifier: AuthVerifier;
  /** Public PWA origin used to build the tablet QR URL. */
  appOrigin: string;
  /** Server-only key for the live pass code (see loadPassKey). */
  passKey: SecretValue;
  challengeTtlSeconds?: number;
  limits?: Partial<AccessLimits>;
  /** Same contract as OnboardingApiDeps.clientAddress (trusted edge only). */
  clientAddress?: (req: ApiRequest) => string | undefined;
  onUnexpectedError?: (error: unknown) => void;
  now?: () => Date;
}

export interface TabletContext {
  userId: string;
  scope: ResolvedScope;
}

export type AccessApi = ((req: ApiRequest) => Promise<ApiResponse>) & {
  /** Staff role + trusted device check shared by every tablet route (and the SSE stream). */
  authorizeTablet(req: ApiRequest): Promise<TabletContext>;
  /** node:http SSE handler for `GET /api/reception/stream?desk_ref=` over a ReceptionFeed. */
  streamHandler(feed: ReceptionFeed, options?: StreamOptions): ReturnType<typeof serveReceptionStream>;
};

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
type FieldSpec = Record<string, (v: unknown) => boolean>;

function parseBody(body: unknown, required: FieldSpec, optional: FieldSpec = {}): Record<string, unknown> {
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

const json = (status: number, body: unknown, headers?: Record<string, string>): ApiResponse => ({ status, body, headers });

function errorResponse(error: unknown): ApiResponse {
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
  return json(500, { error: 'internal_error' });
}

/** HTTP status per challenge rejection (no decision was recorded). */
const REJECTION_STATUS = { invalid_challenge: 400, challenge_expired: 410, challenge_used: 409, idempotency_key_reused: 409 } as const;

export function createAccessApi(deps: AccessApiDeps): AccessApi {
  const { pool } = deps;
  const limits: AccessLimits = { ...DEFAULT_ACCESS_LIMITS, ...deps.limits };
  const ttl = deps.challengeTtlSeconds ?? CHALLENGE_TTL_SECONDS;
  if (!Number.isInteger(ttl) || ttl < CHALLENGE_TTL_RANGE.min || ttl > CHALLENGE_TTL_RANGE.max) {
    throw new Error(`challengeTtlSeconds must be an integer in [${CHALLENGE_TTL_RANGE.min}, ${CHALLENGE_TTL_RANGE.max}]`);
  }
  const now = deps.now ?? (() => new Date());

  async function authenticate(req: ApiRequest): Promise<string> {
    const match = /^Bearer\s+(\S+)$/i.exec(req.headers.authorization ?? '');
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
  const ip = (req: ApiRequest): string => {
    const address = (deps.clientAddress ?? ((r: ApiRequest) => r.remoteAddress))(req)?.trim();
    if (!address) throw new OnboardingError(500, 'client_address_unavailable');
    return address;
  };

  async function authorizeTablet(req: ApiRequest): Promise<TabletContext> {
    const userId = await authenticate(req);
    const scope = await resolveScopeBySlug(pool, userId, selector(req));
    const deny = async (reason: string, extra: Record<string, unknown> = {}): Promise<never> => {
      await audit(pool, { gymId: scope.gymId, actorUserId: userId, action: 'access.reception_denied', result: 'denied', reason });
      throw new OnboardingError(403, reason === 'forbidden_role' ? 'forbidden_role' : 'device_not_trusted', extra);
    };
    if (!STAFF_ROLES.includes(scope.role)) await deny('forbidden_role');
    const device: DeviceTrustState = await deviceTrustState(pool, userId, scope, req.headers[DEVICE_HEADER]);
    if (device.state !== 'trusted') await deny(device.reason, { device });
    return { userId, scope };
  }

  const deskRef = (v: unknown): string | null => (typeof v === 'string' && UUID.test(v) ? v.toLowerCase() : null);

  type Handler = (req: ApiRequest) => Promise<ApiResponse>;
  const routes: Record<string, Handler> = {
    // ---- receptionist tablet ---------------------------------------------------
    'GET /api/reception/desks': async (req) => {
      const { userId, scope } = await authorizeTablet(req);
      return json(200, { desks: await listDesks(pool, userId, scope) });
    },
    'POST /api/reception/desks': async (req) => {
      const { userId, scope } = await authorizeTablet(req);
      const body = parseBody(req.body, { label: (v) => typeof v === 'string' && v.trim().length >= 1 && v.length <= 60 });
      if (scope.role !== 'owner' && scope.role !== 'admin') {
        await audit(pool, { gymId: scope.gymId, actorUserId: userId, action: 'access.reception_denied', result: 'denied', reason: 'forbidden_role' });
        throw new OnboardingError(403, 'forbidden_role');
      }
      return json(201, { desk: await createDesk(pool, scope, (body.label as string).trim()) });
    },
    'POST /api/reception/challenges': async (req) => {
      const { userId, scope } = await authorizeTablet(req);
      const body = parseBody(req.body, { desk_ref: (v) => deskRef(v) !== null });
      await enforceAccessLimit(pool, limits, 'challenge_issue_user', userId, userId);
      let issued;
      try {
        issued = await issueChallenge(pool, userId, scope, deskRef(body.desk_ref)!, ttl);
      } catch (error) {
        if (error instanceof OnboardingError && error.code === 'desk_not_found') {
          await audit(pool, { gymId: scope.gymId, actorUserId: userId, action: 'access.reception_denied', result: 'denied', reason: 'desk_not_found' });
        }
        throw error;
      }
      return json(201, {
        challenge: issued.challenge,
        qr_url: challengeUrl(deps.appOrigin, issued.challenge),
        expires_at: issued.expiresAt,
        ttl_seconds: issued.ttlSeconds,
      });
    },
    'GET /api/reception/events': async (req) => {
      const { userId, scope } = await authorizeTablet(req);
      const desk = req.query?.desk_ref ? deskRef(req.query.desk_ref) : null;
      if (req.query?.desk_ref && !desk) throw new OnboardingError(400, 'invalid_field', { field: 'desk_ref' });
      const since = req.query?.since ? new Date(req.query.since) : null;
      if (since && Number.isNaN(since.getTime())) throw new OnboardingError(400, 'invalid_field', { field: 'since' });
      return json(200, { events: await listReceptionEvents(pool, userId, scope.gymId, { deskId: desk, since }) });
    },

    // ---- member ------------------------------------------------------------------
    'POST /api/access/check-in': async (req) => {
      const userId = await authenticate(req);
      await enforceAccessLimit(pool, limits, 'check_in_user', userId, userId);
      await enforceAccessLimit(pool, limits, 'check_in_ip', ip(req), userId);
      await assertAccessNotLockedOut(pool, limits, 'bad_challenge_user', userId);
      const body = parseBody(req.body, {
        challenge: (v) => typeof v === 'string' && v.length > 0 && v.length <= 300,
        idempotency_key: (v) => typeof v === 'string' && CHECK_IN_IDEMPOTENCY_KEY_PATTERN.test(v),
      });
      // The selector header is optional: the challenge names the gym. When the
      // app sends one it must be the caller's own gym AND match the challenge.
      const slug = selector(req);
      const requestedGymId = slug ? (await resolveScopeBySlug(pool, userId, slug)).gymId : null;

      const challenge = parseScannedChallenge(body.challenge);
      if (!challenge) {
        // Static gate QR, live pass code, garbage: never a credential.
        await audit(pool, { gymId: null, actorUserId: userId, action: 'access.check_in', result: 'denied', reason: 'invalid_challenge', metadata: { stage: 'format' } });
        await recordAccessFailure(pool, limits, 'bad_challenge_user', userId, userId);
        return json(400, rejection('invalid_challenge'));
      }
      const outcome = await checkIn(pool, {
        userId,
        challenge,
        deviceSecret: req.headers[DEVICE_HEADER],
        idempotencyKey: body.idempotency_key as string,
        requestedGymId,
      });
      if (outcome.status === 'rejected') {
        await recordAccessFailure(pool, limits, 'bad_challenge_user', userId, userId);
        const reason = outcome.result.reason as keyof typeof REJECTION_STATUS;
        return json(REJECTION_STATUS[reason], { error: reason, ...outcome.result });
      }
      if (outcome.result.decision === 'granted') return json(200, outcome.result);
      return json(403, { error: 'access_denied', ...outcome.result });
    },
    'GET /api/me/pass': async (req) => {
      const userId = await authenticate(req);
      await enforceAccessLimit(pool, limits, 'pass_user', userId, userId);
      const scope = await resolveScopeBySlug(pool, userId, selector(req));
      const pass = await loadLivePass(pool, userId, scope, req.headers[DEVICE_HEADER], deps.passKey, now());
      const refreshAfter = Math.max(1, Math.ceil((Date.parse(pass.window.endsAt) - Date.parse(pass.serverTime)) / 1000));
      return json(200, { pass, refresh_after_seconds: refreshAfter });
    },
  };

  const rejection = (reason: 'invalid_challenge'): CheckInResult & { error: string } => ({
    error: reason,
    decision: 'denied',
    reason,
    nextAction: nextActionFor(reason),
    message: ACCESS_MEMBER_COPY[reason],
    replayed: false,
    decidedAt: null,
  });

  const handle = async (req: ApiRequest): Promise<ApiResponse> => {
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

  const streamHandler = (feed: ReceptionFeed, options?: StreamOptions) =>
    serveReceptionStream(feed, async (req: IncomingMessage) => {
      try {
        const url = new URL(req.url ?? '/', 'http://localhost');
        // W5: serve only the declared route, so the handler cannot be mounted
        // under an unreviewed path or method.
        if (`${(req.method ?? '').toUpperCase()} ${url.pathname}` !== RECEPTION_STREAM_ROUTE) throw new OnboardingError(404, 'not_found');
        const headers: Record<string, string | undefined> = {};
        for (const [k, v] of Object.entries(req.headers)) headers[k.toLowerCase()] = Array.isArray(v) ? v[0] : v;
        const { userId, scope } = await authorizeTablet({ method: 'GET', path: url.pathname, headers, remoteAddress: req.socket.remoteAddress });
        const raw = url.searchParams.get('desk_ref');
        const desk = raw ? deskRef(raw) : null;
        if (raw && !desk) throw new OnboardingError(400, 'invalid_field');
        return { userId, gymId: scope.gymId, deskId: desk };
      } catch (error) {
        // W5: same error contract as the request routes (specific 401/403 codes;
        // an unexpected failure is a reported 500, never a silent 403).
        const res = errorResponse(error);
        if (res.status === 500) deps.onUnexpectedError?.(error);
        throw new OnboardingError(res.status, (res.body as { error: string }).error);
      }
    }, options);

  return Object.assign(handle, { authorizeTablet, streamHandler });
}

/** Routes each request to the first API that knows the path (W2 onboarding + W4 access). */
export function mountApis(...apis: ((req: ApiRequest) => Promise<ApiResponse>)[]) {
  return async (req: ApiRequest): Promise<ApiResponse> => {
    let last: ApiResponse = { status: 404, body: { error: 'not_found' } };
    for (const api of apis) {
      last = await api(req);
      if (!(last.status === 404 && (last.body as { error?: string } | null)?.error === 'not_found')) return last;
    }
    return last;
  };
}
