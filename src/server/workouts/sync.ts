// SERVER-ONLY. W3 workout-event reconciliation.
//
//  * Tenant scope comes from W2 resolveScopeBySlug (auth.uid() -> active
//    membership); the client never names a gym id or membership id.
//  * Each event is validated, and its idempotency key is RECOMPUTED with the
//    resolved gym selector, so an event recorded for another gym, or altered
//    after it was logged, is rejected rather than stored.
//  * Ingestion holds the membership row lock for the whole batch: concurrent
//    retries of the same member serialise, every event is stored at most once
//    (unique (membership_id, event_id)), and member_seq stays gap-free.
//  * The membership is re-checked inside that transaction, so an ended or
//    suspended membership cannot slip events in between scope resolution and
//    the write (subscription/access state stays server-authoritative).
import type { Pool } from 'pg';
import {
  MAX_SYNC_BATCH,
  validateWorkoutEvent,
  verifyIdempotencyKey,
  type EventResult,
  type PullResponse,
  type StoredWorkoutEvent,
  type WorkoutEvent,
} from '../../domain/workouts.ts';
import { TenantAccessError } from '../tenant-scope.ts';
import { audit, withService, withUserRead } from '../onboarding/common.ts';
import type { ResolvedScope } from '../onboarding/gyms.ts';

export interface IngestOptions {
  now?: number;
}

export async function ingestWorkoutEvents(
  pool: Pool,
  userId: string,
  scope: ResolvedScope,
  input: readonly unknown[],
  options: IngestOptions = {},
): Promise<EventResult[]> {
  if (input.length > MAX_SYNC_BATCH) throw new RangeError('batch too large');
  const now = options.now ?? Date.now();

  // 1. Stateless checks (shape, clock window, idempotency key bound to THIS gym).
  const results: (EventResult | null)[] = [];
  const valid: { index: number; event: WorkoutEvent }[] = [];
  for (const [index, raw] of input.entries()) {
    const rawId = (raw as { event_id?: unknown } | null)?.event_id;
    const echoId = typeof rawId === 'string' && /^[0-9a-f-]{36}$/.test(rawId) ? rawId : null;
    const checked = validateWorkoutEvent(raw, { now });
    if (!checked.ok) {
      results.push({ event_id: echoId, status: 'rejected', code: 'invalid_event', field: checked.field });
      continue;
    }
    if (!(await verifyIdempotencyKey(scope.slug, checked.event))) {
      results.push({ event_id: checked.event.event_id, status: 'rejected', code: 'idempotency_key_mismatch' });
      continue;
    }
    results.push(null);
    valid.push({ index, event: checked.event });
  }

  // 2. Reconcile against the member's stored log under the membership lock.
  let conflicts = 0;
  if (valid.length > 0) {
    await withService(pool, async (c) => {
      const live = await c.query(
        `select 1 from public.gym_memberships
          where id = $1 and gym_id = $2 and user_id = $3 and status = 'active'
            and starts_on <= current_date and (ends_on is null or ends_on >= current_date)
          for no key update`,
        [scope.membershipId, scope.gymId, userId],
      );
      if (live.rowCount !== 1) throw new TenantAccessError('no_active_membership');
      let seq = Number(
        (await c.query<{ max: string }>(`select coalesce(max(member_seq), 0) as max from public.workout_events where membership_id = $1`, [scope.membershipId]))
          .rows[0]!.max,
      );

      for (const { index, event } of valid) {
        const existing = await c.query<{ idempotency_key: string; member_seq: string }>(
          `select idempotency_key, member_seq from public.workout_events where membership_id = $1 and event_id = $2`,
          [scope.membershipId, event.event_id],
        );
        const prior = existing.rows[0];
        if (prior) {
          if (prior.idempotency_key === event.idempotency_key) {
            results[index] = { event_id: event.event_id, status: 'duplicate', member_seq: Number(prior.member_seq) };
          } else {
            conflicts++;
            results[index] = { event_id: event.event_id, status: 'rejected', code: 'event_id_conflict' };
          }
          continue;
        }
        if (event.type === 'set_corrected' || event.type === 'set_voided') {
          // Only this member's log is consulted: another tenant's event id is simply "unknown".
          const target = (
            await c.query<{ event_type: string; session_id: string }>(
              `select event_type, session_id from public.workout_events where membership_id = $1 and event_id = $2`,
              [scope.membershipId, event.data.target_event_id],
            )
          ).rows[0];
          if (target && (target.event_type !== 'set_logged' || target.session_id !== event.session_id)) {
            results[index] = { event_id: event.event_id, status: 'rejected', code: 'invalid_target' };
            continue;
          }
          // Unknown target: accepted; the fold applies it once the target arrives (multi-device merge).
        }
        seq += 1;
        await c.query(
          `insert into public.workout_events
             (gym_id, membership_id, event_id, idempotency_key, event_type, session_id, occurred_at, client_seq, data, member_seq)
           values ($1, $2, $3, $4, $5, $6, $7, $8, $9::jsonb, $10)`,
          [
            scope.gymId, scope.membershipId, event.event_id, event.idempotency_key, event.type, event.session_id,
            event.occurred_at, event.client_seq, JSON.stringify(event.data), seq,
          ],
        );
        results[index] = { event_id: event.event_id, status: 'accepted', member_seq: seq };
      }
    });
  }

  if (conflicts > 0) {
    await audit(pool, {
      gymId: scope.gymId,
      actorUserId: userId,
      action: 'workout.event_conflict',
      result: 'denied',
      reason: 'event_id_reused_with_different_content',
      metadata: { count: conflicts },
    });
  }
  return results as EventResult[];
}

interface EventRow {
  event_id: string;
  idempotency_key: string;
  event_type: WorkoutEvent['type'];
  session_id: string;
  occurred_at: Date;
  client_seq: string;
  data: Record<string, unknown>;
  member_seq: string;
  received_at: Date;
}

export const encodeCursor = (memberSeq: number): string => `ws1.${memberSeq}`;
export function decodeCursor(cursor: string | undefined | null): number | null {
  if (cursor === undefined || cursor === null || cursor === '') return 0;
  const m = /^ws1\.(\d{1,15})$/.exec(cursor);
  return m ? Number(m[1]) : null;
}

/**
 * Returns the caller's own events after `after` (member_seq), oldest first.
 * Read under the member's RLS identity and filtered to the resolved
 * membership, so a member with several gyms only sees the selected gym's log.
 */
export async function pullWorkoutEvents(pool: Pool, userId: string, scope: ResolvedScope, after: number, limit = 200): Promise<PullResponse> {
  const rows = await withUserRead(pool, userId, async (c) =>
    (
      await c.query<EventRow>(
        `select event_id, idempotency_key, event_type, session_id, occurred_at, client_seq, data, member_seq, received_at
           from public.workout_events
          where membership_id = $1 and gym_id = $2 and member_seq > $3
          order by member_seq
          limit $4`,
        [scope.membershipId, scope.gymId, after, limit + 1],
      )
    ).rows,
  );
  const page = rows.slice(0, limit);
  const events = page.map(
    (r): StoredWorkoutEvent =>
      ({
        event_id: r.event_id,
        idempotency_key: r.idempotency_key,
        type: r.event_type,
        session_id: r.session_id,
        occurred_at: r.occurred_at.toISOString(),
        client_seq: Number(r.client_seq),
        data: r.data,
        member_seq: Number(r.member_seq),
        received_at: r.received_at.toISOString(),
      }) as StoredWorkoutEvent,
  );
  const last = events.at(-1)?.member_seq ?? after;
  return { events, cursor: encodeCursor(last), has_more: rows.length > limit };
}
