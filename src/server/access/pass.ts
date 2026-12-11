// SERVER-ONLY. The member's live pass: a non-static display that rotates every
// PASS_WINDOW_SECONDS so a screenshot or a photo of someone else's phone looks
// stale at the desk. It is a USABILITY SIGNAL ONLY: no server path accepts the
// pass code (check-in requires a live reception challenge), and the response
// says so (`authorizesEntry: false`).
import { createHmac } from 'node:crypto';
import type { Pool } from 'pg';
import {
  nextActionFor,
  PASS_CODE_ALPHABET,
  PASS_WINDOW_SECONDS,
  receptionDisplayName,
  type AccessDenialReason,
  type LivePass,
} from '../../domain/access.ts';
import type { SecretValue } from '../env.ts';
import { withUserRead } from '../onboarding/common.ts';
import type { ResolvedScope } from '../onboarding/gyms.ts';
import { loadGymHome } from '../onboarding/home.ts';

/** Deterministic per (membership, window); keyed so it cannot be precomputed client-side. */
export function passCode(key: SecretValue, membershipId: string, windowIndex: number): string {
  const mac = createHmac('sha256', key.reveal()).update(`gymplus-pass:${membershipId}:${windowIndex}`).digest();
  let code = '';
  for (let i = 0; i < 6; i++) code += PASS_CODE_ALPHABET[mac[i]! % PASS_CODE_ALPHABET.length];
  return `${code.slice(0, 3)}-${code.slice(3)}`;
}

export async function loadLivePass(
  pool: Pool, userId: string, scope: ResolvedScope, deviceSecret: string | null | undefined, key: SecretValue, now: Date,
): Promise<LivePass> {
  const home = await loadGymHome(pool, userId, scope, deviceSecret);
  const fullName = await withUserRead(pool, userId, async (c) =>
    (await c.query<{ full_name: string | null }>('select full_name from public.profiles where id = auth.uid()')).rows[0]?.full_name ?? null,
  );
  let blocker: AccessDenialReason | null = null;
  if (scope.role !== 'member') blocker = 'role_not_eligible';
  else if (home.device.state === 'denied') blocker = home.device.reason;
  else if (!home.subscription.grantsAccess) blocker = home.subscription.status === 'expired' ||
    (home.subscription.expiresOn !== null && home.subscription.expiresOn < now.toISOString().slice(0, 10))
    ? 'entitlement_expired' : 'no_entitlement';

  const windowMs = PASS_WINDOW_SECONDS * 1000;
  const index = Math.floor(now.getTime() / windowMs);
  return {
    authorizesEntry: false,
    gym: { name: home.gym.name, primaryColor: home.gym.theme.primaryColor, accentColor: home.gym.theme.accentColor, logoUrl: home.gym.theme.logoUrl },
    memberDisplayName: receptionDisplayName(fullName),
    status: blocker ? 'action_needed' : 'ready',
    nextAction: blocker ? nextActionFor(blocker) : 'enter',
    entitlement: { grantsAccess: home.subscription.grantsAccess, expiresOn: home.subscription.expiresOn },
    deviceTrusted: home.device.state === 'trusted',
    code: passCode(key, scope.membershipId, index),
    window: { startsAt: new Date(index * windowMs).toISOString(), endsAt: new Date((index + 1) * windowMs).toISOString() },
    serverTime: now.toISOString(),
  };
}
