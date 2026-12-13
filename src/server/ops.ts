// SERVER-ONLY. W5 operational procedures over the service-role-only private
// functions added by 20261215000000_w5_pilot_hardening.sql. Used by the ops
// scripts (scripts/ops-*.ts) and by tests; each runs in its own transaction as
// service_role.
import { closeSync, existsSync, fsyncSync, openSync, readFileSync, writeSync } from 'node:fs';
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
 * The Neon Auth identity (email, sessions) must be removed separately with
 * `neon neon-auth user delete <id>`; see docs/runbooks/OPERATIONS.md §7. The
 * auth.users row holds only the uuid and stays, like the pseudonymous ledgers.
 */
export async function eraseMemberPersonalData(pool: Pool, userId: string, requestRef: string): Promise<ErasureResult> {
  return withService(pool, async (c) =>
    (await c.query<{ r: ErasureResult }>('select private.erase_member_personal_data($1, $2) as r', [userId, requestRef])).rows[0]!.r);
}

// -----------------------------------------------------------------------------
// Erasure ledger: the off-database record that makes erasure survive a restore.
//
// Every erasure is appended to a JSON-lines file BEFORE the database erasure
// runs (intent first: a crash between the two leaves an entry that a replay
// simply completes). The file holds only auth uuids, ticket refs and times,
// never names or phones, and is stored with the backups but outside the
// database (OPERATIONS.md §6-§7). After restoring any dump or PITR point,
// `replayErasures` re-applies every entry and `verifyErasures` must report no
// failures before writers restart, so a restore cannot bring back erased PII
// or member access.
// -----------------------------------------------------------------------------

const LEDGER_UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const LEDGER_REF = /^[A-Za-z0-9._-]{3,64}$/;

export interface ErasureLedgerEntry {
  user_id: string;
  request_ref: string;
  recorded_at: string;
}

export interface ErasureStatus {
  tombstoned: boolean;
  profile_pii: boolean;
  open_memberships: number;
  live_entitlements: number;
  usable_devices: number;
  pairings: number;
  reception_display_names: number;
}

/** Appends one entry and fsyncs, so the record is durable before the database is touched. */
export function appendErasureLedger(path: string, userId: string, requestRef: string, now: Date = new Date()): ErasureLedgerEntry {
  const entry: ErasureLedgerEntry = { user_id: userId.toLowerCase(), request_ref: requestRef, recorded_at: now.toISOString() };
  if (!LEDGER_UUID.test(entry.user_id) || !LEDGER_REF.test(entry.request_ref)) throw new Error('invalid erasure ledger entry');
  const fd = openSync(path, 'a', 0o600);
  try {
    writeSync(fd, `${JSON.stringify(entry)}\n`);
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
  return entry;
}

/** Reads and validates the ledger. A malformed line is an error, never skipped. */
export function readErasureLedger(path: string): ErasureLedgerEntry[] {
  if (!existsSync(path)) throw new Error('erasure ledger not found');
  const entries: ErasureLedgerEntry[] = [];
  readFileSync(path, 'utf8').split('\n').forEach((line, i) => {
    if (!line.trim()) return;
    let e: Partial<ErasureLedgerEntry>;
    try {
      e = JSON.parse(line) as Partial<ErasureLedgerEntry>;
    } catch {
      throw new Error(`erasure ledger line ${i + 1} is not JSON`);
    }
    if (typeof e.user_id !== 'string' || !LEDGER_UUID.test(e.user_id) || typeof e.request_ref !== 'string' || !LEDGER_REF.test(e.request_ref)) {
      throw new Error(`erasure ledger line ${i + 1} is invalid`);
    }
    entries.push({ user_id: e.user_id, request_ref: e.request_ref, recorded_at: String(e.recorded_at ?? '') });
  });
  return entries;
}

/** Records the erasure in the ledger, then erases. The ledger write must succeed first. */
export async function recordAndErase(pool: Pool, ledgerPath: string, userId: string, requestRef: string): Promise<ErasureResult> {
  appendErasureLedger(ledgerPath, userId, requestRef);
  return eraseMemberPersonalData(pool, userId.toLowerCase(), requestRef);
}

export async function erasureStatus(pool: Pool, userId: string): Promise<ErasureStatus> {
  return withService(pool, async (c) => (await c.query<{ s: ErasureStatus }>('select private.erasure_status($1) as s', [userId])).rows[0]!.s);
}

/** True when nothing of the erased member is present or usable. */
export function erasureHolds(s: ErasureStatus): boolean {
  return s.tombstoned && !s.profile_pii && s.open_memberships === 0 && s.live_entitlements === 0
    && s.usable_devices === 0 && s.pairings === 0 && s.reception_display_names === 0;
}

/** Re-applies every ledger entry (idempotent; each erasure is its own transaction). */
export async function replayErasures(pool: Pool, entries: ErasureLedgerEntry[]): Promise<{ replayed: number; changed: number }> {
  let changed = 0;
  for (const e of entries) {
    const r = await eraseMemberPersonalData(pool, e.user_id, e.request_ref);
    if (r.memberships_ended + r.entitlements_cancelled + r.devices_revoked_or_cleared + r.pairings_deleted + r.reception_events_blanked > 0) changed++;
  }
  return { replayed: entries.length, changed };
}

/** Ledger entries whose erasure does not hold in this database (empty = safe to resume service). */
export async function verifyErasures(pool: Pool, entries: ErasureLedgerEntry[]): Promise<{ request_ref: string; status: ErasureStatus }[]> {
  const failures: { request_ref: string; status: ErasureStatus }[] = [];
  for (const e of entries) {
    const status = await erasureStatus(pool, e.user_id);
    if (!erasureHolds(status)) failures.push({ request_ref: e.request_ref, status });
  }
  return failures;
}
