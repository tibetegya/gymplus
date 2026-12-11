// SERVER-ONLY. Opaque, rotatable gym join tokens (QR). The token is 256 random
// bits with a fixed prefix; it encodes no gym id, slug or sequence. Only its
// SHA-256 digest is stored, so a database read never yields a usable token.
import { randomBytes } from 'node:crypto';
import type { ClientBase } from 'pg';
import { JOIN_TOKEN_PATTERN } from '../../domain/onboarding.ts';
import { sha256Base64Url } from './common.ts';

export function generateJoinToken(): string {
  return `gpj_${randomBytes(32).toString('base64url')}`;
}

export function hashJoinToken(token: string): string {
  return sha256Base64Url(token);
}

export type JoinTokenRejection = 'malformed' | 'unknown' | 'rotated' | 'revoked' | 'expired' | 'gym_inactive';

export type JoinTokenLookup =
  | { ok: true; gymId: string }
  | { ok: false; reason: JoinTokenRejection; gymId: string | null };

/** Resolves a presented token to its gym. `c` must run as service_role. */
export async function lookupJoinToken(c: ClientBase, token: unknown): Promise<JoinTokenLookup> {
  if (typeof token !== 'string' || !JOIN_TOKEN_PATTERN.test(token)) return { ok: false, reason: 'malformed', gymId: null };
  const { rows } = await c.query<{ gym_id: string; status: string; expired: boolean; gym_active: boolean }>(
    `select t.gym_id, t.status, (t.expires_at is not null and t.expires_at <= now()) as expired, g.active as gym_active
       from public.gym_join_tokens t join public.gyms g on g.id = t.gym_id
      where t.token_hash = $1`,
    [hashJoinToken(token)],
  );
  const row = rows[0];
  if (!row) return { ok: false, reason: 'unknown', gymId: null };
  if (row.status === 'rotated') return { ok: false, reason: 'rotated', gymId: row.gym_id };
  if (row.status === 'revoked') return { ok: false, reason: 'revoked', gymId: row.gym_id };
  if (row.expired) return { ok: false, reason: 'expired', gymId: row.gym_id };
  if (!row.gym_active) return { ok: false, reason: 'gym_inactive', gymId: row.gym_id };
  return { ok: true, gymId: row.gym_id };
}

/**
 * Serialises token changes per gym: concurrent rotations queue on the gym row
 * instead of racing into the one-active-token unique index (which would 500).
 */
async function lockGym(c: ClientBase, gymId: string): Promise<void> {
  await c.query('select 1 from public.gyms where id = $1 for update', [gymId]);
}

/**
 * Retires the gym's active token (if any) and issues a new one. Returns the
 * plaintext exactly once. `c` must run as service_role, and the caller must
 * already have authorised the actor as owner/admin of `gymId`.
 */
export async function rotateJoinToken(
  c: ClientBase,
  gymId: string,
  actorUserId: string,
  expiresAt: Date | null = null,
): Promise<{ token: string; createdAt: string; expiresAt: string | null }> {
  await lockGym(c, gymId);
  await c.query(`update public.gym_join_tokens set status = 'rotated' where gym_id = $1 and status = 'active'`, [gymId]);
  const token = generateJoinToken();
  const { rows } = await c.query<{ created_at: Date; expires_at: Date | null }>(
    `insert into public.gym_join_tokens (gym_id, token_hash, created_by, expires_at)
     values ($1, $2, $3, $4) returning created_at, expires_at`,
    [gymId, hashJoinToken(token), actorUserId, expiresAt],
  );
  const row = rows[0]!;
  return { token, createdAt: row.created_at.toISOString(), expiresAt: row.expires_at?.toISOString() ?? null };
}

/** Revokes the active token without issuing a new one (QR join closed). */
export async function revokeJoinToken(c: ClientBase, gymId: string): Promise<boolean> {
  await lockGym(c, gymId);
  const r = await c.query(`update public.gym_join_tokens set status = 'revoked' where gym_id = $1 and status = 'active'`, [gymId]);
  return (r.rowCount ?? 0) > 0;
}
