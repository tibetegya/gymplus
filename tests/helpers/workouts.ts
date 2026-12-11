// Harness for W3 workout API tests (per-file database clone, like W2).
import type pg from 'pg';
import { combineVerifiers, createHs256Verifier, createJwksVerifier } from '../../src/server/onboarding/auth.ts';
import type { ApiResponse } from '../../src/server/onboarding/api.ts';
import type { RateLimits } from '../../src/server/onboarding/rate-limit.ts';
import { SecretValue } from '../../src/server/env.ts';
import { createWorkoutApi } from '../../src/server/workouts/api.ts';
import { createStaticCatalogProvider, type ExerciseCatalogProvider } from '../../src/server/workouts/opengym-adapter.ts';
import type { SyncTransport } from '../../src/domain/workout-outbox.ts';
import type { EventResult, WorkoutEvent } from '../../src/domain/workouts.ts';
import { ISSUER, JWT_SECRET, mintJwt, TEST_JWKS } from './onboarding.ts';

export const FORK_SOURCE = { source_url: 'https://github.com/tibetegya/opengym-gymplus', source_commit: 'a492f366c70ff8e89766659c4df5b5fa3396144e' };

/** Upstream-shaped exercises, deliberately carrying media fields the adapter must drop. */
export const UPSTREAM_EXERCISES = [
  {
    id: 'barbell-back-squat',
    name: 'Barbell Back Squat',
    category: 'strength',
    primaryMuscles: ['quadriceps', 'glutes'],
    equipment: ['barbell'],
    instructions: ['Brace, sit down between your hips, drive up.', 'See https://gymvisual.com/img/0001.gif for form'],
    textSource: 'opengym',
    media: { image: 'catalogue/media/0001.jpg', animation: 'catalogue/media/0001.gif' },
    gifUrl: 'https://raw.githubusercontent.com/DuarteSantos8/openGym/main/catalogue/media/0001.gif',
    images: ['catalogue/media/0001-a.jpg'],
  },
  {
    id: 'push-up',
    name: 'Push-up',
    category: 'bodyweight',
    primaryMuscles: ['chest', 'triceps'],
    equipment: [],
    instructions: ['Keep a straight line from head to heels.'],
    textSource: 'exercisedb',
    gif_url: 'https://gymvisual.com/push-up.gif',
  },
];

export function staticCatalog(): ExerciseCatalogProvider {
  return createStaticCatalogProvider(UPSTREAM_EXERCISES, FORK_SOURCE);
}

export function workoutHarness(pool: pg.Pool, options: { limits?: Partial<RateLimits>; catalog?: ExerciseCatalogProvider } = {}) {
  const api = createWorkoutApi({
    pool,
    verifier: combineVerifiers({
      jwks: createJwksVerifier({ issuer: ISSUER, fetchJwks: async () => TEST_JWKS }),
      hs256: createHs256Verifier(new SecretValue(JWT_SECRET), { issuer: ISSUER }),
    }),
    catalog: options.catalog ?? staticCatalog(),
    limits: options.limits,
    onUnexpectedError: (error) => {
      if ((error as Error).name !== 'CatalogUnavailableError') console.error('unexpected API error:', error);
    },
  });
  const call = (
    method: string,
    path: string,
    o: { as?: string; gym?: string; body?: unknown; query?: Record<string, string>; headers?: Record<string, string> } = {},
  ): Promise<ApiResponse> => {
    const headers: Record<string, string | undefined> = { ...o.headers };
    if (o.as) headers.authorization = `Bearer ${mintJwt(o.as)}`;
    if (o.gym) headers['x-gymplus-gym'] = o.gym;
    return api({ method, path, headers, body: o.body, query: o.query, remoteAddress: '10.9.9.9' });
  };
  const push = (as: string, gym: string, events: unknown[]) => call('POST', '/api/me/workouts/events', { as, gym, body: { events } });
  /** Outbox transport bound to one user, calling the API in-process. */
  const transportFor = (userId: string, hooks: { loseResponse?: () => boolean } = {}): SyncTransport => ({
    async push(gym: string, events: WorkoutEvent[]) {
      const res = await push(userId, gym, events);
      if (hooks.loseResponse?.()) throw new Error('connection reset after the server committed');
      if (res.status === 200) return { ok: true, results: (res.body as { results: EventResult[] }).results };
      const body = res.body as { error?: string; retry_after_seconds?: number };
      return { ok: false, status: res.status, error: body.error, retry_after_seconds: body.retry_after_seconds };
    },
  });
  return { api, call, push, transportFor };
}

export async function storedEvents(pool: pg.Pool, membershipId: string) {
  const { rows } = await pool.query<{ event_id: string; gym_id: string; member_seq: string; event_type: string }>(
    `select event_id, gym_id, member_seq, event_type from public.workout_events where membership_id = $1 order by member_seq`,
    [membershipId],
  );
  return rows;
}
