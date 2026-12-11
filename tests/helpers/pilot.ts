// W5 harness: every integrated API (W2 onboarding, W3 workouts, W4 access)
// mounted on one handler, behind the W5 instrumentation, on a per-file clone of
// the fixture database. This is the composition a deployment serves.
import { randomBytes } from 'node:crypto';
import type pg from 'pg';
import { createAccessApi, mountApis, RECEPTION_STREAM_ROUTE } from '../../src/server/access/api.ts';
import type { ReceptionFeed, StreamOptions } from '../../src/server/access/feed.ts';
import { createObservability, instrumentApi, instrumentStream, type LogRecord } from '../../src/server/observability.ts';
import { combineVerifiers, createJwksVerifier } from '../../src/server/onboarding/auth.ts';
import { createOnboardingApi, type ApiResponse } from '../../src/server/onboarding/api.ts';
import { createWorkoutApi } from '../../src/server/workouts/api.ts';
import type { SyncTransport } from '../../src/domain/workout-outbox.ts';
import type { EventResult, WorkoutEvent } from '../../src/domain/workouts.ts';
import { PASS_KEY } from './access.ts';
import { APP_ORIGIN, ISSUER, mintJwt, TEST_JWKS, type CallOptions } from './onboarding.ts';
import { staticCatalog } from './workouts.ts';

export function pilotHarness(pool: pg.Pool) {
  const records: LogRecord[] = [];
  const obs = createObservability({ sink: (r) => records.push(r) });
  const verifier = combineVerifiers({ jwks: createJwksVerifier({ issuer: ISSUER, fetchJwks: async () => TEST_JWKS }) });
  const unexpected: unknown[] = [];
  const onUnexpected = (surface: string) => {
    const log = obs.unexpectedError(surface);
    return (error: unknown) => {
      unexpected.push(error);
      log(error);
    };
  };
  const access = createAccessApi({
    pool, verifier, appOrigin: APP_ORIGIN, passKey: PASS_KEY,
    limits: { check_in_user: { limit: 10_000, windowSeconds: 60 }, bad_challenge_user: { limit: 10_000, windowSeconds: 600 } },
    onUnexpectedError: onUnexpected('access'),
  });
  const api = instrumentApi(
    mountApis(
      createOnboardingApi({
        pool, verifier, appOrigin: APP_ORIGIN,
        limits: { token_admin_user: { limit: 10_000, windowSeconds: 600 }, join_user: { limit: 10_000, windowSeconds: 600 }, join_ip: { limit: 10_000, windowSeconds: 600 }, device_user: { limit: 10_000, windowSeconds: 600 } },
        onUnexpectedError: onUnexpected('onboarding'),
      }),
      createWorkoutApi({ pool, verifier, catalog: staticCatalog(), onUnexpectedError: onUnexpected('workouts') }),
      access,
    ),
    obs,
    { surface: 'pilot' },
  );

  const call = (method: string, path: string, o: CallOptions = {}): Promise<ApiResponse> => {
    const headers: Record<string, string | undefined> = { ...o.headers };
    if (o.token) headers.authorization = `Bearer ${o.token}`;
    else if (o.as) headers.authorization = `Bearer ${mintJwt(o.as)}`;
    if (o.gym) headers['x-gymplus-gym'] = o.gym;
    if (o.device) headers['x-gymplus-device'] = o.device;
    return api({ method, path, headers, body: o.body, query: o.query, remoteAddress: o.ip ?? '10.5.0.1' });
  };

  const transportFor = (userId: string): SyncTransport => ({
    async push(gym: string, events: WorkoutEvent[]) {
      const res = await call('POST', '/api/me/workouts/events', { as: userId, gym, body: { events } });
      if (res.status === 200) return { ok: true, results: (res.body as { results: EventResult[] }).results };
      const body = res.body as { error?: string; retry_after_seconds?: number };
      return { ok: false, status: res.status, error: body.error, retry_after_seconds: body.retry_after_seconds };
    },
  });

  /** The W4 SSE route as a deployment serves it: node:http, behind instrumentStream. */
  const streamHandler = (feed: ReceptionFeed, options?: StreamOptions) =>
    instrumentStream(access.streamHandler(feed, options), obs, { route: RECEPTION_STREAM_ROUTE, surface: 'pilot-stream' });

  return { api, access, call, obs, records, unexpected, transportFor, streamHandler };
}

export const idem = (): string => randomBytes(16).toString('base64url');
