// SERVER-ONLY. Database-backed rate limiting (private.rate_limit_*), so limits
// hold across server instances. Buckets are digests: raw IPs and user ids are
// never stored. Only the FIRST denial in a window is audited, so a flood of
// rejected requests cannot grow audit_events without bound.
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
  /** Staff device recoveries, per acting staff user. */
  staff_recovery_user: { limit: 10, windowSeconds: 3600 },
  /** Join-token rotate/revoke, per acting owner/admin. */
  token_admin_user: { limit: 10, windowSeconds: 600 },
  /** W3 workout sync (push and pull), per user. Generous: an outbox drains in batches after reconnecting. */
  workout_user: { limit: 240, windowSeconds: 600 },
} satisfies Record<string, RateLimitRule>;

export type RateLimitName = keyof typeof DEFAULT_RATE_LIMITS;
export type RateLimits = Record<RateLimitName, RateLimitRule>;

function bucket(name: RateLimitName, subject: string): string {
  return `${name}:${sha256Base64Url(`${name}\u0000${subject}`)}`;
}

/** Counts one hit against `name` for `subject`; throws 429 when over the limit (first denial per window audited). */
export async function enforceRateLimit(
  pool: Pool,
  limits: RateLimits,
  name: RateLimitName,
  subject: string,
  actorUserId: string | null = null,
): Promise<{ hits: number; limit: number }> {
  const rule = limits[name];
  const { retry, hits } = await withService(pool, async (c) => {
    const { rows } = await c.query<{ retry: number; hits: number }>(
      'select retry_after as retry, hits from private.rate_limit_hit($1, $2, $3)',
      [bucket(name, subject), rule.limit, rule.windowSeconds],
    );
    return rows[0] ?? { retry: 0, hits: 0 };
  });
  if (retry > 0) {
    if (hits === rule.limit + 1) {
      await audit(pool, { gymId: null, action: 'rate_limit.exceeded', result: 'denied', actorUserId, metadata: { rule: name } });
    }
    throw new OnboardingError(429, 'rate_limited', { retry_after_seconds: retry });
  }
  return { hits, limit: rule.limit };
}

/**
 * Counts a failure for a lockout rule. When the failure count reaches the limit
 * the lockout starts; that moment is audited exactly once.
 */
export async function recordLockoutFailure(
  pool: Pool,
  limits: RateLimits,
  name: RateLimitName,
  subject: string,
  actorUserId: string | null = null,
): Promise<void> {
  const { hits, limit } = await enforceRateLimit(pool, limits, name, subject, actorUserId);
  if (hits === limit) {
    await audit(pool, { gymId: null, action: 'rate_limit.lockout_started', result: 'denied', actorUserId, metadata: { rule: name } });
  }
}

/** Throws 429 if `subject` is locked out under `name`, without counting a hit (not re-audited). */
export async function assertNotLockedOut(pool: Pool, limits: RateLimits, name: RateLimitName, subject: string): Promise<void> {
  const rule = limits[name];
  const retryAfter = await withService(pool, async (c) => {
    const { rows } = await c.query<{ retry: number }>('select private.rate_limit_peek($1, $2, $3) as retry', [
      bucket(name, subject),
      rule.limit,
      rule.windowSeconds,
    ]);
    return rows[0]?.retry ?? 0;
  });
  if (retryAfter > 0) throw new OnboardingError(429, 'rate_limited', { retry_after_seconds: retryAfter });
}
