// SERVER-ONLY. Explicit device registration, replacement and recovery for the
// thin pilot.
//
// Model: the PWA generates a random device secret (>= 256 bits) once and keeps
// it in its own storage. The server stores only SHA-256(secret) in
// device_registrations.device_key_hash (W1). No browser fingerprint is used.
// One trusted device per membership:
//   * first device ever registered on a membership is trusted immediately;
//   * any later device is `pending` until approved, either from the currently
//     trusted device (self_service) or by gym staff after an in-person check
//     (staff_recovery, for lost/broken phones);
//   * each approval swaps the trusted device (old -> revoked) and is written to
//     the device_switches ledger; at most `device_switch_limit` switches per
//     `device_switch_window_days` (gym setting). Owners/admins may exceed the
//     limit only with a recorded reason.
import type { ClientBase, Pool } from 'pg';
import {
  DEVICE_SECRET_PATTERN,
  type DeviceRegistrationOutcome,
  type DeviceTrustState,
} from '../../domain/onboarding.ts';
import type { DeviceStatus, GymRole } from '../../domain/states.ts';
import { audit, OnboardingError, sha256Base64Url, withService, withUserRead } from './common.ts';
import type { ResolvedScope } from './gyms.ts';

export function hashDeviceSecret(secret: string): string {
  return sha256Base64Url(`gymplus-device:${secret}`);
}

interface DeviceRow {
  id: string;
  device_key_hash: string;
  status: DeviceStatus;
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

/** Device trust for the caller's membership, read under the caller's own RLS. */
export async function deviceTrustState(pool: Pool, userId: string, scope: ResolvedScope, secret: string | null | undefined): Promise<DeviceTrustState> {
  const devices = await withUserRead(pool, userId, async (c) =>
    (
      await c.query<DeviceRow>(
        `select id, device_key_hash, status, registered_at from public.device_registrations where membership_id = $1`,
        [scope.membershipId],
      )
    ).rows,
  );
  return trustStateFor(devices, secret);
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

async function lockActiveMembership(c: ClientBase, membershipId: string): Promise<void> {
  const r = await c.query<{ status: string }>(`select status from public.gym_memberships where id = $1 for update`, [membershipId]);
  if (r.rows[0]?.status !== 'active') throw new OnboardingError(403, 'membership_not_active');
}

async function devicesOf(c: ClientBase, membershipId: string): Promise<DeviceRow[]> {
  return (
    await c.query<DeviceRow>(
      `select id, device_key_hash, status, registered_at from public.device_registrations
        where membership_id = $1 order by registered_at`,
      [membershipId],
    )
  ).rows;
}

export async function registerDevice(
  pool: Pool,
  userId: string,
  scope: ResolvedScope,
  input: { secret: string; label: string | null },
): Promise<{ outcome: DeviceRegistrationOutcome; device: DeviceTrustState }> {
  if (!DEVICE_SECRET_PATTERN.test(input.secret)) throw new OnboardingError(400, 'invalid_device_secret');
  const hash = hashDeviceSecret(input.secret);
  const outcome = await withService(pool, async (c): Promise<DeviceRegistrationOutcome> => {
    await lockActiveMembership(c, scope.membershipId);
    const devices = await devicesOf(c, scope.membershipId);
    const same = devices.find((d) => d.device_key_hash === hash);
    if (same?.status === 'trusted') return 'already_trusted';
    if (same?.status === 'pending') return 'already_pending';
    if (same?.status === 'revoked') throw new OnboardingError(403, 'device_revoked');

    const firstDevice = !devices.some((d) => d.status === 'trusted' || d.status === 'revoked');
    // Only one pending device at a time: a newer registration supersedes older ones.
    await c.query(
      `update public.device_registrations set status = 'revoked' where membership_id = $1 and status = 'pending'`,
      [scope.membershipId],
    );
    const inserted = await c.query<{ id: string }>(
      `insert into public.device_registrations (gym_id, membership_id, label, device_key_hash, status)
       values ($1, $2, $3, $4, 'pending') returning id`,
      [scope.gymId, scope.membershipId, input.label, hash],
    );
    if (firstDevice) {
      await c.query(`update public.device_registrations set status = 'trusted' where id = $1`, [inserted.rows[0]!.id]);
      return 'trusted_first_device';
    }
    return 'pending_approval';
  });
  await audit(pool, {
    gymId: scope.gymId,
    actorUserId: userId,
    action: 'device.registered',
    result: 'success',
    targetTable: 'gym_memberships',
    targetId: scope.membershipId,
    metadata: { outcome },
  });
  return { outcome, device: await deviceTrustState(pool, userId, scope, input.secret) };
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

/** Swaps the trusted device for `toDeviceId` and writes the ledger row. Caller holds the membership lock. */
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
  await c.query(`update public.device_registrations set status = 'trusted' where id = $1`, [toDeviceId]);
  await c.query(
    `insert into public.device_switches (gym_id, membership_id, from_device_id, to_device_id, method, approved_by, over_limit, override_reason)
     values ($1, $2, $3, $4, $5, $6, $7, $8)`,
    [
      scope.gymId,
      scope.membershipId,
      previous.rows[0]?.id ?? null,
      toDeviceId,
      ledger.method,
      ledger.approvedBy,
      ledger.overLimit,
      ledger.overrideReason,
    ],
  );
}

/**
 * Self-service replacement: the member approves their pending new device from
 * the currently trusted one (proven by presenting that device's secret).
 */
export async function approveReplacementFromTrustedDevice(
  pool: Pool,
  userId: string,
  scope: ResolvedScope,
  currentSecret: string | null | undefined,
): Promise<void> {
  const state = await deviceTrustState(pool, userId, scope, currentSecret);
  if (state.state !== 'trusted') {
    await audit(pool, {
      gymId: scope.gymId,
      actorUserId: userId,
      action: 'device.replace_denied',
      result: 'denied',
      reason: state.reason,
      targetTable: 'gym_memberships',
      targetId: scope.membershipId,
    });
    throw new OnboardingError(403, 'device_not_trusted', { device: state });
  }
  try {
    await withService(pool, async (c) => {
      await lockActiveMembership(c, scope.membershipId);
      const pending = (await devicesOf(c, scope.membershipId)).filter((d) => d.status === 'pending').at(-1);
      if (!pending) throw new OnboardingError(404, 'no_pending_device');
      const { used, limit } = await switchesInWindow(c, scope.gymId, scope.membershipId);
      if (used >= limit) throw new OnboardingError(429, 'device_switch_limit_reached', { limit });
      await swapTrustedDevice(c, scope, pending.id, { method: 'self_service', approvedBy: userId, overLimit: false, overrideReason: null });
    });
  } catch (error) {
    if (error instanceof OnboardingError) {
      await audit(pool, {
        gymId: scope.gymId,
        actorUserId: userId,
        action: 'device.replace_denied',
        result: 'denied',
        reason: error.code,
        targetTable: 'gym_memberships',
        targetId: scope.membershipId,
      });
    }
    throw error;
  }
  await audit(pool, {
    gymId: scope.gymId,
    actorUserId: userId,
    action: 'device.replaced',
    result: 'success',
    targetTable: 'gym_memberships',
    targetId: scope.membershipId,
    metadata: { method: 'self_service' },
  });
}

const STAFF: readonly GymRole[] = ['owner', 'admin', 'staff'];

export interface PendingDeviceView {
  deviceRef: string;
  memberName: string | null;
  label: string | null;
  registeredAt: string;
}

/** Pending devices in the staff member's resolved gym, read under the staff member's RLS. */
export async function listPendingDevices(pool: Pool, staffUserId: string, scope: ResolvedScope): Promise<PendingDeviceView[]> {
  if (!STAFF.includes(scope.role)) throw new OnboardingError(403, 'forbidden_role');
  return withUserRead(pool, staffUserId, async (c) => {
    const { rows } = await c.query<{ id: string; full_name: string | null; label: string | null; registered_at: Date }>(
      `select d.id, p.full_name, d.label, d.registered_at
         from public.device_registrations d
         join public.gym_memberships m on m.id = d.membership_id and m.gym_id = d.gym_id
         left join public.profiles p on p.id = m.user_id
        where d.gym_id = $1 and d.status = 'pending' and m.status = 'active'
        order by d.registered_at`,
      [scope.gymId],
    );
    return rows.map((r) => ({ deviceRef: r.id, memberName: r.full_name, label: r.label, registeredAt: r.registered_at.toISOString() }));
  });
}

/**
 * Staff-assisted recovery (lost/broken phone): after an in-person identity
 * check at reception, staff approve the member's pending device. The target is
 * looked up under the staff member's RLS *and* pinned to their resolved gym.
 */
export async function staffRecoverDevice(
  pool: Pool,
  staffUserId: string,
  scope: ResolvedScope,
  input: { deviceRef: string; overrideReason: string | null },
): Promise<void> {
  const deny = async (code: string, status = 403, details: Record<string, unknown> = {}): Promise<never> => {
    await audit(pool, {
      gymId: scope.gymId,
      actorUserId: staffUserId,
      action: 'device.recovery_denied',
      result: 'denied',
      reason: code,
    });
    throw new OnboardingError(status, code, details);
  };
  if (!STAFF.includes(scope.role)) return deny('forbidden_role');
  const target = await withUserRead(pool, staffUserId, async (c) => {
    const { rows } = await c.query<{ id: string; membership_id: string; status: DeviceStatus; user_id: string }>(
      `select d.id, d.membership_id, d.status, m.user_id
         from public.device_registrations d
         join public.gym_memberships m on m.id = d.membership_id and m.gym_id = d.gym_id
        where d.id = $1 and d.gym_id = $2`,
      [input.deviceRef, scope.gymId],
    );
    return rows[0];
  });
  if (!target) return deny('device_not_found', 404);
  if (target.user_id === staffUserId) return deny('cannot_recover_own_device');
  if (target.status !== 'pending') return deny('device_not_pending', 409);

  const canOverride = scope.role === 'owner' || scope.role === 'admin';
  const member = { gymId: scope.gymId, membershipId: target.membership_id };
  let overLimit = false;
  try {
    await withService(pool, async (c) => {
      await lockActiveMembership(c, member.membershipId);
      const current = await c.query<{ status: DeviceStatus }>(`select status from public.device_registrations where id = $1`, [target.id]);
      if (current.rows[0]?.status !== 'pending') throw new OnboardingError(409, 'device_not_pending');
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
    });
  } catch (error) {
    if (error instanceof OnboardingError) return deny(error.code, error.status, error.details);
    throw error;
  }
  await audit(pool, {
    gymId: scope.gymId,
    actorUserId: staffUserId,
    action: 'device.recovered',
    result: 'success',
    targetTable: 'device_registrations',
    targetId: target.id,
    metadata: { method: 'staff_recovery', verification: 'in_person', over_limit: overLimit },
  });
}
