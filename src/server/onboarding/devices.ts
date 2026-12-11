// SERVER-ONLY. Explicit device registration, replacement and recovery for the
// thin pilot.
//
// Model: the PWA generates a random device secret (>= 256 bits) once and keeps
// it in its own storage. The server stores only a digest of it in
// device_registrations.device_key_hash (W1). No browser fingerprint is used.
// One trusted device per membership:
//   * the first device ever registered on a membership is trusted immediately;
//   * any later device is `pending` and receives a short-lived PAIRING CODE that
//     only that device displays (the server keeps a salted digest);
//   * a pending device becomes trusted only when its own pairing code is
//     presented — from the currently trusted device (self_service), or by gym
//     staff after an in-person identity check (staff_recovery). A session alone
//     cannot approve anything, and approval is bound to one specific device:
//     registering another device never replaces or invalidates a pending one;
//   * pending rows created outside this module (W1's direct PostgREST insert)
//     have no pairing and can never be approved;
//   * each approval swaps the trusted device (old -> revoked), revokes every
//     other pending device of the membership and is written to the
//     device_switches ledger; at most `device_switch_limit` switches per
//     `device_switch_window_days`. Owners/admins may exceed the limit only with
//     a recorded reason.
import { randomInt, timingSafeEqual } from 'node:crypto';
import type { ClientBase, Pool } from 'pg';
import {
  DEVICE_SECRET_PATTERN,
  normalizePairingCode,
  PAIRING_CODE_ALPHABET,
  type DeviceRegistrationOutcome,
  type DeviceTrustState,
} from '../../domain/onboarding.ts';
import type { DeviceStatus, GymRole } from '../../domain/states.ts';
import { audit, OnboardingError, sha256Base64Url, withService, withUserRead } from './common.ts';
import type { ResolvedScope } from './gyms.ts';

/** Pairing codes live 10 minutes; 5 wrong codes burn a device's code. */
export const PAIRING_TTL_SECONDS = 600;
export const PAIRING_MAX_FAILURES = 5;
/** Server-registered pending devices awaiting approval, per membership. */
export const MAX_LIVE_PENDING_DEVICES = 3;

export function hashDeviceSecret(secret: string): string {
  return sha256Base64Url(`gymplus-device:${secret}`);
}

function hashPairingCode(deviceId: string, code: string): string {
  return sha256Base64Url(`gymplus-pairing:${deviceId}:${code}`);
}

function generatePairingCode(): string {
  let code = '';
  for (let i = 0; i < 8; i++) code += PAIRING_CODE_ALPHABET[randomInt(PAIRING_CODE_ALPHABET.length)];
  return code;
}

const sameDigest = (a: string, b: string) => a.length === b.length && timingSafeEqual(Buffer.from(a), Buffer.from(b));

interface DeviceRow {
  id: string;
  device_key_hash: string;
  status: DeviceStatus;
  label: string | null;
  registered_at: Date;
}

function trustStateFor(devices: DeviceRow[], secret: string | null | undefined): DeviceTrustState {
  if (!secret || !DEVICE_SECRET_PATTERN.test(secret)) return { state: 'denied', reason: 'no_device_presented' };
  const hash = hashDeviceSecret(secret);
  const mine = devices.find((d) => d.device_key_hash === hash);
  if (mine?.status === 'trusted') return { state: 'trusted' };
  if (mine?.status === 'pending') return { state: 'denied', reason: 'device_pending_approval' };
  if (mine?.status === 'revoked') return { state: 'denied', reason: 'device_revoked' };
  return devices.some((d) => d.status === 'trusted')
    ? { state: 'denied', reason: 'device_mismatch' }
    : { state: 'denied', reason: 'device_not_registered' };
}

async function readOwnDevices(pool: Pool, userId: string, membershipId: string): Promise<DeviceRow[]> {
  return withUserRead(pool, userId, async (c) =>
    (
      await c.query<DeviceRow>(
        `select id, device_key_hash, status, label, registered_at from public.device_registrations
          where membership_id = $1 order by registered_at`,
        [membershipId],
      )
    ).rows,
  );
}

/** Device trust for the caller's membership, read under the caller's own RLS. */
export async function deviceTrustState(pool: Pool, userId: string, scope: ResolvedScope, secret: string | null | undefined): Promise<DeviceTrustState> {
  return trustStateFor(await readOwnDevices(pool, userId, scope.membershipId), secret);
}

/** The member's own devices, without ids or digests; `thisDevice` marks the presenting one. */
export async function listMyDevices(pool: Pool, userId: string, scope: ResolvedScope, secret: string | null | undefined) {
  const hash = secret && DEVICE_SECRET_PATTERN.test(secret) ? hashDeviceSecret(secret) : null;
  return (await readOwnDevices(pool, userId, scope.membershipId)).map((d) => ({
    label: d.label,
    status: d.status,
    registeredAt: d.registered_at.toISOString(),
    thisDevice: d.device_key_hash === hash,
  }));
}

/** Verifies the presented device; a denial is audited and returned as an explicit state. */
export async function verifyDevice(pool: Pool, userId: string, scope: ResolvedScope, secret: string | null | undefined): Promise<DeviceTrustState> {
  const state = await deviceTrustState(pool, userId, scope, secret);
  if (state.state === 'denied') {
    await audit(pool, {
      gymId: scope.gymId,
      actorUserId: userId,
      action: 'device.verify_denied',
      result: 'denied',
      reason: state.reason,
      targetTable: 'gym_memberships',
      targetId: scope.membershipId,
    });
  }
  return state;
}

async function lockActiveMembership(c: ClientBase, membershipId: string): Promise<{ role: GymRole; userId: string }> {
  const r = await c.query<{ status: string; role: GymRole; user_id: string }>(
    `select status, role, user_id from public.gym_memberships where id = $1 for update`,
    [membershipId],
  );
  const row = r.rows[0];
  if (row?.status !== 'active') throw new OnboardingError(403, 'membership_not_active');
  return { role: row.role, userId: row.user_id };
}

async function devicesOf(c: ClientBase, membershipId: string): Promise<DeviceRow[]> {
  return (
    await c.query<DeviceRow>(
      `select id, device_key_hash, status, label, registered_at from public.device_registrations
        where membership_id = $1 order by registered_at`,
      [membershipId],
    )
  ).rows;
}

/** Issues (or re-issues) the pairing code for a pending device. Returns the plaintext once. */
async function issuePairing(c: ClientBase, scope: { gymId: string; membershipId: string }, deviceId: string) {
  const code = generatePairingCode();
  const { rows } = await c.query<{ expires_at: Date }>(
    `insert into public.device_pairings (device_id, gym_id, membership_id, code_hash, expires_at)
     values ($1, $2, $3, $4, now() + make_interval(secs => $5))
     on conflict (device_id) do update
       set code_hash = excluded.code_hash, expires_at = excluded.expires_at, failed_attempts = 0, created_at = now()
     returning expires_at`,
    [deviceId, scope.gymId, scope.membershipId, hashPairingCode(deviceId, code), PAIRING_TTL_SECONDS],
  );
  return { code: `${code.slice(0, 4)}-${code.slice(4)}`, expiresAt: rows[0]!.expires_at.toISOString() };
}

export interface RegistrationResult {
  outcome: DeviceRegistrationOutcome;
  device: DeviceTrustState;
  /** Present for pending devices: show it on THIS device only; enter it on the trusted device or give it to reception. */
  pairing?: { code: string; expiresAt: string };
}

export async function registerDevice(
  pool: Pool,
  userId: string,
  scope: ResolvedScope,
  input: { secret: string; label: string | null },
): Promise<RegistrationResult> {
  if (!DEVICE_SECRET_PATTERN.test(input.secret)) throw new OnboardingError(400, 'invalid_device_secret');
  const hash = hashDeviceSecret(input.secret);
  let result: Omit<RegistrationResult, 'device'>;
  try {
    result = await withService(pool, async (c): Promise<Omit<RegistrationResult, 'device'>> => {
      await lockActiveMembership(c, scope.membershipId);
      const devices = await devicesOf(c, scope.membershipId);
      const same = devices.find((d) => d.device_key_hash === hash);
      if (same?.status === 'trusted') return { outcome: 'already_trusted' };
      if (same?.status === 'revoked') throw new OnboardingError(403, 'device_revoked');
      if (same?.status === 'pending') {
        // Possession of this device's secret refreshes its own code; nothing else changes.
        return { outcome: 'already_pending', pairing: await issuePairing(c, scope, same.id) };
      }

      const firstDevice = !devices.some((d) => d.status === 'trusted' || d.status === 'revoked');
      if (!firstDevice) {
        const live = await c.query<{ n: number }>(
          `select count(*)::int as n from public.device_pairings p
             join public.device_registrations d on d.id = p.device_id
            where p.membership_id = $1 and d.status = 'pending' and p.expires_at > now()`,
          [scope.membershipId],
        );
        if (live.rows[0]!.n >= MAX_LIVE_PENDING_DEVICES) throw new OnboardingError(429, 'too_many_pending_devices');
      }
      const inserted = await c.query<{ id: string }>(
        `insert into public.device_registrations (gym_id, membership_id, label, device_key_hash, status)
         values ($1, $2, $3, $4, 'pending') returning id`,
        [scope.gymId, scope.membershipId, input.label, hash],
      );
      const id = inserted.rows[0]!.id;
      if (firstDevice) {
        await c.query(`update public.device_registrations set status = 'trusted' where id = $1`, [id]);
        return { outcome: 'trusted_first_device' };
      }
      return { outcome: 'pending_approval', pairing: await issuePairing(c, scope, id) };
    });
  } catch (error) {
    if (error instanceof OnboardingError) {
      await audit(pool, {
        gymId: scope.gymId, actorUserId: userId, action: 'device.register_denied', result: 'denied', reason: error.code,
        targetTable: 'gym_memberships', targetId: scope.membershipId,
      });
    }
    throw error;
  }
  await audit(pool, {
    gymId: scope.gymId,
    actorUserId: userId,
    action: 'device.registered',
    result: 'success',
    targetTable: 'gym_memberships',
    targetId: scope.membershipId,
    metadata: { outcome: result.outcome },
  });
  return { ...result, device: await deviceTrustState(pool, userId, scope, input.secret) };
}

/**
 * Finds the pending device whose pairing code matches, under the membership
 * lock. Wrong codes count against every live pairing of the membership
 * (optionally only `onlyDeviceId`) and burn a code after PAIRING_MAX_FAILURES.
 */
async function matchPairing(c: ClientBase, membershipId: string, rawCode: string, onlyDeviceId?: string): Promise<string | null> {
  const code = normalizePairingCode(rawCode);
  const { rows } = await c.query<{ device_id: string; code_hash: string }>(
    `select p.device_id, p.code_hash from public.device_pairings p
       join public.device_registrations d on d.id = p.device_id
      where p.membership_id = $1 and d.status = 'pending' and p.expires_at > now()
        and ($2::uuid is null or p.device_id = $2::uuid)`,
    [membershipId, onlyDeviceId ?? null],
  );
  const hit = code ? rows.find((r) => sameDigest(r.code_hash, hashPairingCode(r.device_id, code))) : undefined;
  if (hit) return hit.device_id;
  if (rows.length > 0) {
    await c.query(
      `update public.device_pairings set failed_attempts = failed_attempts + 1 where device_id = any($1::uuid[])`,
      [rows.map((r) => r.device_id)],
    );
    await c.query(`delete from public.device_pairings where device_id = any($1::uuid[]) and failed_attempts >= $2`, [
      rows.map((r) => r.device_id),
      PAIRING_MAX_FAILURES,
    ]);
  }
  // Returned, not thrown: the caller COMMITS so the failure counter sticks.
  return null;
}

async function switchesInWindow(c: ClientBase, gymId: string, membershipId: string): Promise<{ used: number; limit: number }> {
  const { rows } = await c.query<{ used: number; limit: number }>(
    `select (select count(*)::int from public.device_switches d
              where d.membership_id = $2
                and d.created_at > now() - make_interval(days => coalesce(s.device_switch_window_days, 30))) as used,
            coalesce(s.device_switch_limit, 2) as limit
       from (select 1) one
       left join public.gym_onboarding_settings s on s.gym_id = $1`,
    [gymId, membershipId],
  );
  return rows[0]!;
}

/** Swaps the trusted device for `toDeviceId`, clears other pending devices and writes the ledger. Caller holds the membership lock. */
async function swapTrustedDevice(
  c: ClientBase,
  scope: { gymId: string; membershipId: string },
  toDeviceId: string,
  ledger: { method: 'self_service' | 'staff_recovery'; approvedBy: string; overLimit: boolean; overrideReason: string | null },
): Promise<void> {
  const previous = await c.query<{ id: string }>(
    `update public.device_registrations set status = 'revoked'
      where membership_id = $1 and status = 'trusted' returning id`,
    [scope.membershipId],
  );
  await c.query(`update public.device_registrations set status = 'trusted' where id = $1 and status = 'pending'`, [toDeviceId]);
  // Consent was given for exactly one device; every other pending one is retired.
  await c.query(
    `update public.device_registrations set status = 'revoked' where membership_id = $1 and status = 'pending' and id <> $2`,
    [scope.membershipId, toDeviceId],
  );
  await c.query(`delete from public.device_pairings where membership_id = $1`, [scope.membershipId]);
  await c.query(
    `insert into public.device_switches (gym_id, membership_id, from_device_id, to_device_id, method, approved_by, over_limit, override_reason)
     values ($1, $2, $3, $4, $5, $6, $7, $8)`,
    [scope.gymId, scope.membershipId, previous.rows[0]?.id ?? null, toDeviceId, ledger.method, ledger.approvedBy, ledger.overLimit, ledger.overrideReason],
  );
}

/**
 * Self-service replacement: on the currently trusted device (proven by its
 * secret) the member enters the pairing code displayed on the new device.
 */
export async function approveReplacementFromTrustedDevice(
  pool: Pool,
  userId: string,
  scope: ResolvedScope,
  currentSecret: string | null | undefined,
  pairingCode: string,
): Promise<{ approvedLabel: string | null }> {
  const deny = async (reason: string): Promise<void> => {
    await audit(pool, {
      gymId: scope.gymId, actorUserId: userId, action: 'device.replace_denied', result: 'denied', reason,
      targetTable: 'gym_memberships', targetId: scope.membershipId,
    });
  };
  const state = await deviceTrustState(pool, userId, scope, currentSecret);
  if (state.state !== 'trusted') {
    await deny(state.reason);
    throw new OnboardingError(403, 'device_not_trusted', { device: state });
  }
  let outcome: { id: string; label: string | null } | { failed: 'invalid_pairing_code' };
  try {
    outcome = await withService(pool, async (c) => {
      await lockActiveMembership(c, scope.membershipId);
      // Re-check under the lock: the approving device must still be the trusted one.
      const devices = await devicesOf(c, scope.membershipId);
      if (trustStateFor(devices, currentSecret).state !== 'trusted') throw new OnboardingError(403, 'device_not_trusted');
      const target = await matchPairing(c, scope.membershipId, pairingCode);
      if (!target) return { failed: 'invalid_pairing_code' as const };
      const { used, limit } = await switchesInWindow(c, scope.gymId, scope.membershipId);
      if (used >= limit) throw new OnboardingError(429, 'device_switch_limit_reached', { limit });
      await swapTrustedDevice(c, scope, target, { method: 'self_service', approvedBy: userId, overLimit: false, overrideReason: null });
      return { id: target, label: devices.find((d) => d.id === target)?.label ?? null };
    });
  } catch (error) {
    if (error instanceof OnboardingError) await deny(error.code);
    throw error;
  }
  if ('failed' in outcome) {
    await deny(outcome.failed);
    throw new OnboardingError(403, outcome.failed);
  }
  const approved = outcome;
  await audit(pool, {
    gymId: scope.gymId,
    actorUserId: userId,
    action: 'device.replaced',
    result: 'success',
    targetTable: 'device_registrations',
    targetId: approved.id,
    metadata: { method: 'self_service' },
  });
  return { approvedLabel: approved.label };
}

const STAFF: readonly GymRole[] = ['owner', 'admin', 'staff'];

/** Which target roles an actor may recover devices for (mirrors W1 can_assign_role). */
export function canRecoverFor(actor: GymRole, target: GymRole): boolean {
  if (actor === 'owner') return true;
  if (actor === 'admin') return target === 'staff' || target === 'trainer' || target === 'member';
  if (actor === 'staff') return target === 'trainer' || target === 'member';
  return false;
}

export interface PendingDeviceView {
  deviceRef: string;
  memberName: string | null;
  label: string | null;
  registeredAt: string;
  awaitingCode: boolean;
}

/**
 * Pending devices in the staff member's resolved gym, read under the staff
 * member's RLS. `deviceRef` is an internal id: staff-only, never in member views.
 */
export async function listPendingDevices(pool: Pool, staffUserId: string, scope: ResolvedScope): Promise<PendingDeviceView[]> {
  if (!STAFF.includes(scope.role)) throw new OnboardingError(403, 'forbidden_role');
  const rows = await withUserRead(pool, staffUserId, async (c) =>
    (
      await c.query<{ id: string; full_name: string | null; label: string | null; registered_at: Date; role: GymRole }>(
        `select d.id, p.full_name, d.label, d.registered_at, m.role
           from public.device_registrations d
           join public.gym_memberships m on m.id = d.membership_id and m.gym_id = d.gym_id
           left join public.profiles p on p.id = m.user_id
          where d.gym_id = $1 and d.status = 'pending' and m.status = 'active' and m.user_id <> auth.uid()
          order by d.registered_at`,
        [scope.gymId],
      )
    ).rows,
  );
  const live = await withService(pool, async (c) =>
    new Set(
      (await c.query<{ device_id: string }>(`select device_id from public.device_pairings where gym_id = $1 and expires_at > now()`, [scope.gymId]))
        .rows.map((r) => r.device_id),
    ),
  );
  return rows
    .filter((r) => canRecoverFor(scope.role, r.role))
    .map((r) => ({ deviceRef: r.id, memberName: r.full_name, label: r.label, registeredAt: r.registered_at.toISOString(), awaitingCode: live.has(r.id) }));
}

/**
 * Staff-assisted recovery (lost/broken phone): after an in-person identity
 * check, staff enter the pairing code shown on the member's new device. The
 * target is looked up under the staff member's RLS, pinned to their resolved
 * gym, limited by role hierarchy, and the code must belong to that device.
 */
export async function staffRecoverDevice(
  pool: Pool,
  staffUserId: string,
  scope: ResolvedScope,
  input: { deviceRef: string; pairingCode: string; overrideReason: string | null },
): Promise<void> {
  const deny = async (code: string, status = 403, details: Record<string, unknown> = {}): Promise<never> => {
    await audit(pool, {
      gymId: scope.gymId,
      actorUserId: staffUserId,
      action: 'device.recovery_denied',
      result: 'denied',
      reason: code,
      targetTable: 'device_registrations',
      targetId: input.deviceRef,
    });
    throw new OnboardingError(status, code, details);
  };
  if (!STAFF.includes(scope.role)) return deny('forbidden_role');
  const target = await withUserRead(pool, staffUserId, async (c) => {
    const { rows } = await c.query<{ id: string; membership_id: string; status: DeviceStatus; user_id: string; role: GymRole }>(
      `select d.id, d.membership_id, d.status, m.user_id, m.role
         from public.device_registrations d
         join public.gym_memberships m on m.id = d.membership_id and m.gym_id = d.gym_id
        where d.id = $1 and d.gym_id = $2`,
      [input.deviceRef, scope.gymId],
    );
    return rows[0];
  });
  if (!target) return deny('device_not_found', 404);
  if (target.user_id === staffUserId) return deny('cannot_recover_own_device');
  if (!canRecoverFor(scope.role, target.role)) return deny('target_role_not_allowed');
  if (target.status !== 'pending') return deny('device_not_pending', 409);

  const canOverride = scope.role === 'owner' || scope.role === 'admin';
  const member = { gymId: scope.gymId, membershipId: target.membership_id };
  let overLimit = false;
  let matched: boolean;
  try {
    matched = await withService(pool, async (c) => {
      const locked = await lockActiveMembership(c, member.membershipId);
      if (!canRecoverFor(scope.role, locked.role)) throw new OnboardingError(403, 'target_role_not_allowed');
      if (!(await matchPairing(c, member.membershipId, input.pairingCode, target.id))) return false;
      const { used, limit } = await switchesInWindow(c, member.gymId, member.membershipId);
      if (used >= limit) {
        if (!canOverride || !input.overrideReason) throw new OnboardingError(429, 'device_switch_limit_reached', { limit });
        overLimit = true;
      }
      await swapTrustedDevice(c, member, target.id, {
        method: 'staff_recovery',
        approvedBy: staffUserId,
        overLimit,
        overrideReason: overLimit ? input.overrideReason : null,
      });
      return true;
    });
  } catch (error) {
    if (error instanceof OnboardingError) return deny(error.code, error.status, error.details);
    throw error;
  }
  if (!matched) return deny('invalid_pairing_code');
  await audit(pool, {
    gymId: scope.gymId,
    actorUserId: staffUserId,
    action: 'device.recovered',
    result: 'success',
    targetTable: 'device_registrations',
    targetId: target.id,
    metadata: { method: 'staff_recovery', verification: 'in_person_and_pairing_code', over_limit: overLimit },
  });
}
