// SERVER-ONLY. W4 rate limits on the shared W2 primitive (private.rate_limit_hit),
// kept in this module so W4 does not edit W2's rule table. Buckets are digests:
// raw user ids and addresses are never stored. Only the first denial of a
// window is audited.
import type { Pool } from 'pg';
import { audit, OnboardingError, sha256Base64Url, withService } from '../onboarding/common.ts';
import type { RateLimitRule } from '../onboarding/rate-limit.ts';

export const DEFAULT_ACCESS_LIMITS = {
  /** Challenge issuance per receptionist (tablet rotates every ~20 s and after each scan). */
  challenge_issue_user: { limit: 240, windowSeconds: 600 },
  /** Check-in attempts per member. */
  check_in_user: { limit: 12, windowSeconds: 60 },
  /** Check-in attempts per client address (a busy front desk shares Wi-Fi). */
  check_in_ip: { limit: 300, windowSeconds: 60 },
  /** Rejected challenges per member; reaching it locks the member out of check-in for the window. */
  bad_challenge_user: { limit: 10, windowSeconds: 600 },
  /** Live pass refreshes per member (one per 15 s window is normal). */
  pass_user: { limit: 60, windowSeconds: 600 },
} satisfies Record<string, RateLimitRule>;

export type AccessLimitName = keyof typeof DEFAULT_ACCESS_LIMITS;
export type AccessLimits = Record<AccessLimitName, RateLimitRule>;

const bucket = (name: AccessLimitName, subject: string) => `${name}:${sha256Base64Url(`${name}\u0000${subject}`)}`;

async function hit(pool: Pool, rule: RateLimitRule, name: AccessLimitName, subject: string) {
  return withService(pool, async (c) => {
    const { rows } = await c.query<{ retry: number; hits: number }>(
      'select retry_after as retry, hits from private.rate_limit_hit($1, $2, $3)',
      [bucket(name, subject), rule.limit, rule.windowSeconds],
    );
    return rows[0] ?? { retry: 0, hits: 0 };
  });
}

/** Counts one hit; throws 429 when over the limit. */
export async function enforceAccessLimit(
  pool: Pool, limits: AccessLimits, name: AccessLimitName, subject: string, actorUserId: string | null,
): Promise<void> {
  const rule = limits[name];
  const { retry, hits } = await hit(pool, rule, name, subject);
  if (retry > 0) {
    if (hits === rule.limit + 1) {
      await audit(pool, { gymId: null, action: 'rate_limit.exceeded', result: 'denied', actorUserId, metadata: { rule: name } });
    }
    throw new OnboardingError(429, 'rate_limited', { retry_after_seconds: retry });
  }
}

/** Throws 429 while `subject` is locked out under `name` (does not count a hit). */
export async function assertAccessNotLockedOut(pool: Pool, limits: AccessLimits, name: AccessLimitName, subject: string): Promise<void> {
  const rule = limits[name];
  const retry = await withService(pool, async (c) => {
    const { rows } = await c.query<{ retry: number }>('select private.rate_limit_peek($1, $2, $3) as retry', [
      bucket(name, subject), rule.limit, rule.windowSeconds,
    ]);
    return rows[0]?.retry ?? 0;
  });
  if (retry > 0) throw new OnboardingError(429, 'rate_limited', { retry_after_seconds: retry });
}

/** Counts a failure toward a lockout; the moment the lockout starts is audited once. */
export async function recordAccessFailure(
  pool: Pool, limits: AccessLimits, name: AccessLimitName, subject: string, actorUserId: string | null,
): Promise<void> {
  const rule = limits[name];
  const { hits } = await hit(pool, rule, name, subject);
  if (hits === rule.limit) {
    await audit(pool, { gymId: null, action: 'rate_limit.lockout_started', result: 'denied', actorUserId, metadata: { rule: name } });
  }
}
