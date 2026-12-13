// SERVER-ONLY. Server-validated gym join. The gym is determined solely by a
// valid join token (QR) or a directory listing that allows open join — never
// by a client-supplied gym id. The member is always the authenticated caller
// and always joins with role `member` (an existing invitation keeps its role).
import type { Pool } from 'pg';
import type { GymRole, MembershipStatus } from '../../domain/states.ts';
import { audit, OnboardingError, withService } from './common.ts';
import { directoryGymBySlug, publicGymProfile, type PublicGymProfile } from './gyms.ts';
import { lookupJoinToken, type JoinTokenRejection } from './join-tokens.ts';

export type JoinRequest = { via: 'qr'; token: string } | { via: 'directory'; gym: string };
export type JoinOutcome = 'joined' | 'already_member' | 'invitation_accepted';

export interface JoinResult {
  outcome: JoinOutcome;
  gym: PublicGymProfile;
  role: GymRole;
}

/** Thrown for every invalid/rotated/revoked/expired token: one indistinguishable client error. */
export class InvalidJoinTokenError extends OnboardingError {
  readonly rejection: JoinTokenRejection;
  readonly gymId: string | null;
  constructor(rejection: JoinTokenRejection, gymId: string | null) {
    super(404, 'invalid_join_token');
    this.rejection = rejection;
    this.gymId = gymId;
  }
}

/** Resolves what a QR token points at, for the pre-auth landing page. */
export async function previewJoinToken(pool: Pool, token: unknown): Promise<PublicGymProfile> {
  return withService(pool, async (c) => {
    const found = await lookupJoinToken(c, token);
    if (!found.ok) throw new InvalidJoinTokenError(found.reason, found.gymId);
    const gym = await publicGymProfile(c, found.gymId);
    if (!gym) throw new InvalidJoinTokenError('gym_inactive', found.gymId);
    return gym;
  });
}

export async function joinGym(pool: Pool, userId: string, request: JoinRequest): Promise<JoinResult> {
  let gymId: string | null = null;
  try {
    const result = await withService(pool, async (c) => {
      let gym: PublicGymProfile | null;
      if (request.via === 'qr') {
        const found = await lookupJoinToken(c, request.token);
        if (!found.ok) throw new InvalidJoinTokenError(found.reason, found.gymId);
        gymId = found.gymId;
        gym = await publicGymProfile(c, found.gymId);
      } else {
        const listed = await directoryGymBySlug(c, request.gym);
        if (!listed || listed.joinMode !== 'open') throw new OnboardingError(403, 'directory_join_unavailable');
        gymId = listed.gymId;
        gym = listed;
      }
      if (!gym) throw new InvalidJoinTokenError('gym_inactive', gymId);

      // W5: take the per-member lock shared with erase_member_personal_data()
      // before touching memberships. If an erasure committed first we see its
      // tombstone and refuse; if this join commits first, the waiting erasure
      // sees and ends the membership created here. Either order leaves an
      // erased person with no active membership.
      const lock = await c.query<{ erased: boolean }>('select private.lock_member($1) as erased', [userId]);
      if (lock.rows[0]?.erased) throw new OnboardingError(403, 'account_erased');

      // The authenticated identity must exist (and not be banned) in Neon Auth:
      // register_identity copies only the id into auth.users, and the profiles ->
      // auth.users foreign key rejects anything it did not register (ADR 0006 §3).
      const registered = await c.query<{ ok: boolean }>('select private.register_identity($1) as ok', [userId]);
      if (!registered.rows[0]?.ok) throw new OnboardingError(401, 'unauthenticated');
      try {
        await c.query('insert into public.profiles (id) values ($1) on conflict (id) do nothing', [userId]);
      } catch (error) {
        if ((error as { code?: string }).code === '23503') throw new OnboardingError(401, 'unauthenticated');
        throw error;
      }

      const existing = await c.query<{ id: string; status: MembershipStatus; role: GymRole }>(
        `select id, status, role from public.gym_memberships where gym_id = $1 and user_id = $2 for update`,
        [gymId, userId],
      );
      const current = existing.rows[0];
      let outcome: JoinOutcome;
      let role: GymRole = 'member';
      if (!current) {
        const inserted = await c.query<{ role: GymRole }>(
          `insert into public.gym_memberships (gym_id, user_id, role, status)
           values ($1, $2, 'member', 'active')
           on conflict (gym_id, user_id) do nothing
           returning role`,
          [gymId, userId],
        );
        if (inserted.rowCount === 0) {
          // W5: a concurrent join by the same user (double tap, two tabs) committed
          // first. ON CONFLICT waited for it, so a fresh READ COMMITTED snapshot sees
          // that row: answer like a retry (idempotent) instead of a 409.
          const raced = await c.query<{ status: MembershipStatus; role: GymRole }>(
            `select status, role from public.gym_memberships where gym_id = $1 and user_id = $2`,
            [gymId, userId],
          );
          if (raced.rows[0]?.status !== 'active') throw new OnboardingError(409, 'join_conflict_retry');
          role = raced.rows[0].role;
          outcome = 'already_member';
        } else {
          outcome = 'joined';
        }
      } else if (current.status === 'invited') {
        // Server activation of the caller's OWN invitation (W1 contract).
        await c.query(`update public.gym_memberships set status = 'active' where id = $1`, [current.id]);
        role = current.role;
        outcome = 'invitation_accepted';
      } else if (current.status === 'active') {
        role = current.role;
        outcome = 'already_member';
      } else {
        throw new OnboardingError(403, current.status === 'suspended' ? 'membership_suspended' : 'membership_ended');
      }
      return { outcome, gym, role };
    });
    await audit(pool, {
      gymId,
      actorUserId: userId,
      action: 'onboarding.joined',
      result: 'success',
      metadata: { via: request.via, outcome: result.outcome },
    });
    return result;
  } catch (error) {
    if (error instanceof InvalidJoinTokenError) {
      await audit(pool, {
        gymId: error.gymId,
        actorUserId: userId,
        action: 'join_token.rejected',
        result: 'denied',
        reason: error.rejection,
        metadata: { via: 'qr' },
      });
    } else if (error instanceof OnboardingError) {
      await audit(pool, {
        gymId,
        actorUserId: userId,
        action: 'onboarding.join_denied',
        result: 'denied',
        reason: error.code,
        metadata: { via: request.via },
      });
    }
    throw error;
  }
}
