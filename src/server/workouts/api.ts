// SERVER-ONLY. W3 HTTP surface: exercise catalogue (offline-cacheable) and
// workout sync. Same conventions as the W2 onboarding API (ApiRequest /
// ApiResponse, strict bodies, x-gymplus-gym selector, no internal ids), and
// mountable next to it (see combineApis).
//
//   GET  /api/workouts/exercises        catalogue; ETag / If-None-Match -> 304
//   POST /api/me/workouts/events        push up to 50 outbox events -> per-event results
//   GET  /api/me/workouts/events?after= pull own events after a cursor (reconcile other devices)
import type { Pool } from 'pg';
import { GYM_SELECTOR_HEADER, GYM_SLUG_PATTERN } from '../../domain/onboarding.ts';
import { MAX_SYNC_BATCH } from '../../domain/workouts.ts';
import { TenantAccessError } from '../tenant-scope.ts';
import { errorResponse, json, parseBody, type ApiRequest, type ApiResponse } from '../onboarding/api.ts';
import type { AuthVerifier } from '../onboarding/auth.ts';
import { audit, OnboardingError } from '../onboarding/common.ts';
import { resolveScopeBySlug, type ResolvedScope } from '../onboarding/gyms.ts';
import { DEFAULT_RATE_LIMITS, enforceRateLimit, type RateLimits } from '../onboarding/rate-limit.ts';
import { CatalogUnavailableError, type ExerciseCatalogProvider } from './opengym-adapter.ts';
import { decodeCursor, ingestWorkoutEvents, pullWorkoutEvents } from './sync.ts';

export interface WorkoutApiDeps {
  pool: Pool;
  verifier: AuthVerifier;
  catalog: ExerciseCatalogProvider;
  limits?: Partial<RateLimits>;
  onUnexpectedError?: (error: unknown) => void;
  /** Injectable clock (tests). */
  now?: () => number;
}

/** Body limit the HTTP adapter must allow for a full sync batch (toNodeHandler maxBodyBytes). */
export const WORKOUT_MAX_BODY_BYTES = 64 * 1024;

export function createWorkoutApi(deps: WorkoutApiDeps): (req: ApiRequest) => Promise<ApiResponse> {
  const { pool } = deps;
  const limits: RateLimits = { ...DEFAULT_RATE_LIMITS, ...deps.limits };
  const now = deps.now ?? Date.now;

  async function authenticate(req: ApiRequest): Promise<string> {
    const match = /^Bearer\s+(\S+)$/i.exec(req.headers.authorization ?? '');
    const user = match ? await deps.verifier.verify(match[1]!) : null;
    if (!user) throw new OnboardingError(401, 'unauthenticated');
    return user.userId;
  }

  async function scopeFor(req: ApiRequest, userId: string): Promise<ResolvedScope> {
    const raw = req.headers[GYM_SELECTOR_HEADER]?.trim() || null;
    if (raw && (!GYM_SLUG_PATTERN.test(raw) || raw.length > 80)) throw new OnboardingError(400, 'invalid_gym_selector');
    return resolveScopeBySlug(pool, userId, raw);
  }

  type Handler = (req: ApiRequest) => Promise<ApiResponse>;
  const routes: Record<string, Handler> = {
    'GET /api/workouts/exercises': async (req) => {
      const userId = await authenticate(req);
      await scopeFor(req, userId); // members of some gym only; content is not tenant data
      let catalog;
      try {
        catalog = await deps.catalog.catalog();
      } catch (error) {
        if (error instanceof CatalogUnavailableError) {
          deps.onUnexpectedError?.(error);
          throw new OnboardingError(503, 'catalog_unavailable');
        }
        throw error;
      }
      const etag = `"${catalog.version}"`;
      const headers = { etag, 'cache-control': 'private, no-cache' };
      // If-None-Match may list several validators and use weak comparison (RFC 9110 §13.1.2).
      const inm = req.headers['if-none-match'];
      const matches = inm !== undefined && (inm.trim() === '*' || inm.split(',').some((t) => t.trim().replace(/^W\//, '') === etag));
      if (matches) return { status: 304, body: null, headers };
      return json(200, catalog, headers);
    },

    'POST /api/me/workouts/events': async (req) => {
      const userId = await authenticate(req);
      await enforceRateLimit(pool, limits, 'workout_user', userId, userId);
      const body = parseBody(req.body, {
        events: (v) => Array.isArray(v) && v.length >= 1 && v.length <= MAX_SYNC_BATCH,
      });
      const scope = await scopeFor(req, userId);
      try {
        const results = await ingestWorkoutEvents(pool, userId, scope, body.events as unknown[], { now: now() });
        return json(200, { results });
      } catch (error) {
        if (error instanceof TenantAccessError) {
          // Membership ended/suspended between scope resolution and the write.
          await audit(pool, { gymId: scope.gymId, actorUserId: userId, action: 'workout.sync_denied', result: 'denied', reason: error.reason });
        }
        throw error;
      }
    },

    'GET /api/me/workouts/events': async (req) => {
      const userId = await authenticate(req);
      await enforceRateLimit(pool, limits, 'workout_user', userId, userId);
      const after = decodeCursor(req.query?.after);
      if (after === null) throw new OnboardingError(400, 'invalid_field', { field: 'after' });
      const rawLimit = req.query?.limit;
      const limit = rawLimit === undefined ? 200 : Number(rawLimit);
      if (!Number.isInteger(limit) || limit < 1 || limit > 500) throw new OnboardingError(400, 'invalid_field', { field: 'limit' });
      const scope = await scopeFor(req, userId);
      return json(200, await pullWorkoutEvents(pool, userId, scope, after, limit));
    },
  };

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

/** Mounts several APIs on one handler: the first non-404 answer wins. */
export function combineApis(...apis: ((req: ApiRequest) => Promise<ApiResponse>)[]): (req: ApiRequest) => Promise<ApiResponse> {
  return async (req) => {
    let last: ApiResponse = json(404, { error: 'not_found' });
    for (const api of apis) {
      last = await api(req);
      if (!(last.status === 404 && (last.body as { error?: string } | null)?.error === 'not_found')) return last;
    }
    return last;
  };
}
