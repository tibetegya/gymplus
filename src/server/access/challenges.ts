// SERVER-ONLY. Reception desks and the server-issued QR challenge.
//
// The receptionist tablet (an owner/admin/staff session on a TRUSTED W2
// device) asks for a challenge for one desk. The server returns a fresh
// 256-bit nonce, stores only its digest, and retires every older live
// challenge of that desk. The plaintext is shown once, as a QR, and is
// consumed by exactly one check-in (private.access_check_in).
import { randomBytes } from 'node:crypto';
import type { Pool } from 'pg';
import { CHALLENGE_TTL_RANGE } from '../../domain/access.ts';
import { OnboardingError, sha256Base64Url, withService, withUserRead } from '../onboarding/common.ts';
import type { ResolvedScope } from '../onboarding/gyms.ts';

export function hashChallenge(challenge: string): string {
  return sha256Base64Url(`gymplus-access-challenge:${challenge}`);
}

export const newChallenge = (): string => `gpc_${randomBytes(32).toString('base64url')}`;

export interface IssuedChallenge {
  challenge: string;
  expiresAt: string;
  ttlSeconds: number;
}

export async function issueChallenge(
  pool: Pool, staffUserId: string, scope: ResolvedScope, deskId: string, ttlSeconds: number,
): Promise<IssuedChallenge> {
  if (!Number.isInteger(ttlSeconds) || ttlSeconds < CHALLENGE_TTL_RANGE.min || ttlSeconds > CHALLENGE_TTL_RANGE.max) {
    throw new Error('challenge TTL out of range');
  }
  const challenge = newChallenge();
  try {
    const row = await withService(pool, async (c) => (
      await c.query<{ expires_at: Date }>(
        'select expires_at from private.access_issue_challenge($1, $2, $3, $4, $5)',
        [scope.gymId, deskId, hashChallenge(challenge), ttlSeconds, staffUserId],
      )
    ).rows[0]!);
    return { challenge, expiresAt: row.expires_at.toISOString(), ttlSeconds };
  } catch (error) {
    if ((error as { code?: string }).code === 'P0002') throw new OnboardingError(404, 'desk_not_found');
    throw error;
  }
}

/** Desks of the staff member's gym, read under their own RLS. */
export async function listDesks(pool: Pool, userId: string, scope: ResolvedScope) {
  return withUserRead(pool, userId, async (c) =>
    (
      await c.query<{ id: string; label: string; active: boolean }>(
        'select id, label, active from public.reception_desks where gym_id = $1 order by created_at, label',
        [scope.gymId],
      )
    ).rows.map((d) => ({ deskRef: d.id, label: d.label, active: d.active })),
  );
}

/** Owner/admin creates a desk (service role; the trigger audits it). */
export async function createDesk(pool: Pool, scope: ResolvedScope, label: string) {
  const row = await withService(pool, async (c) => (
    await c.query<{ id: string; label: string; active: boolean }>(
      'insert into public.reception_desks (gym_id, label) values ($1, $2) returning id, label, active',
      [scope.gymId, label],
    )
  ).rows[0]!);
  return { deskRef: row.id, label: row.label, active: row.active };
}
