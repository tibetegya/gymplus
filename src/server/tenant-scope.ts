// Tenant resolution for server request handlers. The tenant is derived from
// the authenticated user's active memberships; a client-supplied gym id is
// only a *selector* among those memberships and is never trusted on its own.
import type { ClientBase } from 'pg';
import type { GymRole } from '../domain/states.ts';
import { withCaller } from './db-context.ts';

export interface TenantScope {
  gymId: string;
  membershipId: string;
  role: GymRole;
}

export type TenantDenialReason = 'unauthenticated' | 'no_active_membership' | 'not_a_member_of_requested_gym' | 'ambiguous_tenant';

export class TenantAccessError extends Error {
  readonly reason: TenantDenialReason;
  constructor(reason: TenantDenialReason) {
    super(`tenant access denied: ${reason}`);
    this.reason = reason;
  }
}

export interface ResolveTenantOptions {
  /** Untrusted gym id from the request (path, header, body). */
  requestedGymId?: string | null;
  /** Called on every denial so the caller can audit it (see recordAuditEvent). */
  onDenied?: (reason: TenantDenialReason) => Promise<void> | void;
}

export async function resolveTenantScope(
  client: ClientBase,
  userId: string | null | undefined,
  options: ResolveTenantOptions = {},
): Promise<TenantScope> {
  const deny = async (reason: TenantDenialReason): Promise<never> => {
    await options.onDenied?.(reason);
    throw new TenantAccessError(reason);
  };
  if (!userId) return deny('unauthenticated');

  // Runs under the user's own RLS identity; the user_id predicate is
  // auth.uid(), not the function argument, so a forged id cannot widen scope.
  const memberships = await withCaller(
    client,
    { kind: 'user', userId },
    async (c) =>
      (
        await c.query<{ gym_id: string; id: string; role: GymRole }>(
          `select m.gym_id, m.id, m.role
             from public.gym_memberships m
            where m.user_id = auth.uid()
              and m.status = 'active'
              and m.starts_on <= current_date
              and (m.ends_on is null or m.ends_on >= current_date)
            order by m.created_at`,
        )
      ).rows,
    { rollback: true },
  );

  if (memberships.length === 0) return deny('no_active_membership');

  const requested = options.requestedGymId?.trim();
  if (requested) {
    const match = memberships.find((m) => m.gym_id === requested);
    if (!match) return deny('not_a_member_of_requested_gym');
    return { gymId: match.gym_id, membershipId: match.id, role: match.role };
  }
  if (memberships.length > 1) return deny('ambiguous_tenant');
  const only = memberships[0]!;
  return { gymId: only.gym_id, membershipId: only.id, role: only.role };
}
