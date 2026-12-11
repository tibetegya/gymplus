// SERVER-ONLY. Database-backed rate limiting (private.rate_limit_*), so limits
// hold across server instances. Buckets are digests: raw IPs and user ids are
// never stored.
import type { Pool } from 'pg';
import { audit, OnboardingError, sha256Base64Url, withService } from './common.ts';

export interface RateLimitRule {
  limit: number;
  windowSeconds: number;
}

export const DEFAULT_RATE_LIMITS = {
  /** Anonymous directory search, per client address. */
  directory_ip: { limit: 30, windowSeconds: 60 },
  /** Anonymous join-token / directory previews, per client address. */
  preview_ip: { limit: 20, windowSeconds: 60 },
  /** Join attempts, per authenticated user. */
  join_user: { limit: 10, windowSeconds: 600 },
  /** Join attempts, per client address. */
  join_ip: { limit: 30, windowSeconds: 600 },
  /** Invalid/rotated token presentations, per client address; locks the address out of token checks. */
  invalid_token_ip: { limit: 5, windowSeconds: 900 },
  /** Device registration/approval/verification calls, per user. */
  device_user: { limit: 20, windowSeconds: 600 },
} satisfies Record<string, RateLimitRule>;

export type RateLimitName = keyof typeof DEFAULT_RATE_LIMITS;
export type RateLimits = Record<RateLimitName, RateLimitRule>;

function bucket(name: RateLimitName, subject: string): string {
  return `${name}:${sha256Base64Url(`${name}\u0000${subject}`)}`;
}

async function denied(pool: Pool, name: RateLimitName, retryAfter: number, actorUserId: string | null): Promise<never> {
  await audit(pool, {
    gymId: null,
    action: 'rate_limit.exceeded',
    result: 'denied',
    actorUserId,
    metadata: { rule: name },
  });
  throw new OnboardingError(429, 'rate_limited', { retry_after_seconds: retryAfter });
}

/** Counts one hit against `name` for `subject`; throws 429 (audited) when over the limit. */
export async function enforceRateLimit(
  pool: Pool,
  limits: RateLimits,
  name: RateLimitName,
  subject: string,
  actorUserId: string | null = null,
): Promise<void> {
  const rule = limits[name];
  const retryAfter = await withService(pool, async (c) => {
    const { rows } = await c.query<{ retry: number }>('select private.rate_limit_hit($1, $2, $3) as retry', [
      bucket(name, subject),
      rule.limit,
      rule.windowSeconds,
    ]);
    return rows[0]?.retry ?? 0;
  });
  if (retryAfter > 0) await denied(pool, name, retryAfter, actorUserId);
}

/** Throws 429 if `subject` is already over `name` without counting a hit (lockouts). */
export async function assertNotLockedOut(
  pool: Pool,
  limits: RateLimits,
  name: RateLimitName,
  subject: string,
  actorUserId: string | null = null,
): Promise<void> {
  const rule = limits[name];
  const retryAfter = await withService(pool, async (c) => {
    const { rows } = await c.query<{ retry: number }>('select private.rate_limit_peek($1, $2, $3) as retry', [
      bucket(name, subject),
      rule.limit,
      rule.windowSeconds,
    ]);
    return rows[0]?.retry ?? 0;
  });
  if (retryAfter > 0) await denied(pool, name, retryAfter, actorUserId);
}
