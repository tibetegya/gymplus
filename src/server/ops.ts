// SERVER-ONLY. W5 operational procedures over the service-role-only private
// functions added by 20261215000000_w5_pilot_hardening.sql. Used by the ops
// scripts (scripts/ops-*.ts) and by tests; each runs in its own transaction as
// service_role.
import type { Pool } from 'pg';
import { withService } from './onboarding/common.ts';

export interface PilotMetrics {
  window: { from: string; to: string };
  onboarding: { joined: number; with_trusted_device: number; with_first_check_in: number; join_denied: number };
  check_ins: {
    granted: number;
    denied: number;
    members_admitted: number;
    scan_to_decision_seconds_p50: number | null;
    scan_to_decision_seconds_p90: number | null;
    denied_by_reason: Record<string, number>;
  };
  desk: { queued_check_ins: number; seconds_per_check_in_p50: number | null; seconds_per_check_in_p90: number | null };
  workouts: { events_stored: number; members_syncing: number; sessions: number; event_conflicts: number; sync_denied: number };
  devices: { self_service_replacements: number; staff_recoveries: number; over_limit_overrides: number };
}

/** Aggregate pilot measures for one gym (by slug) over [from, to). Counts only; no identifiers. */
export async function pilotMetrics(pool: Pool, gymSlug: string, from: Date, to: Date): Promise<PilotMetrics> {
  return withService(pool, async (c) => {
    const gym = await c.query<{ id: string }>('select id from public.gyms where slug = $1', [gymSlug]);
    if (!gym.rows[0]) throw new Error('unknown gym');
    const { rows } = await c.query<{ m: PilotMetrics }>('select private.pilot_metrics($1, $2, $3) as m', [gym.rows[0].id, from, to]);
    return rows[0]!.m;
  });
}

export interface PurgeResult {
  rate_limit_counters: number;
  device_pairings: number;
  access_challenges: number;
}

/** Deletes expired short-lived server state (never ledgers). Safe to run hourly or daily. */
export async function purgeOperationalState(pool: Pool, now: Date = new Date()): Promise<PurgeResult> {
  return withService(pool, async (c) => (await c.query<{ r: PurgeResult }>('select private.purge_operational_state($1) as r', [now])).rows[0]!.r);
}

export interface ErasureResult {
  memberships_ended: number;
  entitlements_cancelled: number;
  devices_revoked_or_cleared: number;
  pairings_deleted: number;
  reception_events_blanked: number;
  profile_cleared: boolean;
}

/**
 * Removes a member's direct identifiers and ends their access in every gym.
 * `requestRef` is the erasure ticket id (letters, digits, . _ -), never a name.
 * The Supabase Auth identity (email/phone) must be removed separately with the
 * Auth admin API; see docs/runbooks/OPERATIONS.md.
 */
export async function eraseMemberPersonalData(pool: Pool, userId: string, requestRef: string): Promise<ErasureResult> {
  return withService(pool, async (c) =>
    (await c.query<{ r: ErasureResult }>('select private.erase_member_personal_data($1, $2) as r', [userId, requestRef])).rows[0]!.r);
}
