// SERVER-ONLY. Human review, opt-out/deletion and retention operations for
// P1 sales leads. `client` must run as service_role (see withCaller).
// None of these operations contacts the business: "approved" only records a
// human decision; any follow-up is manual and outside this system.
import type { ClientBase } from 'pg';
import { canTransitionReview, type LeadReviewStatus } from '../../domain/leads/review.ts';

const OPERATOR_REF = /^[A-Za-z0-9._:@-]{1,128}$/;

export class LeadReviewError extends Error {}

export interface ReviewDecision {
  leadId: string;
  to: LeadReviewStatus;
  /** Internal sales-operator reference (not a gym membership). */
  reviewer: string;
  note?: string | null;
}

export async function setLeadReview(client: ClientBase, decision: ReviewDecision): Promise<{ from: LeadReviewStatus; to: LeadReviewStatus }> {
  if (!OPERATOR_REF.test(decision.reviewer)) throw new LeadReviewError('reviewer must be an operator reference');
  const { rows: [current] } = await client.query<{ review_status: LeadReviewStatus }>(
    `select review_status from sales.leads where id = $1 for update`,
    [decision.leadId],
  );
  if (!current) throw new LeadReviewError('lead not found');
  if (!canTransitionReview(current.review_status, decision.to)) {
    throw new LeadReviewError(`invalid review transition ${current.review_status} -> ${decision.to}`);
  }
  await client.query(
    `update sales.leads set review_status = $2, reviewed_by = $3, review_note = $4 where id = $1`,
    [decision.leadId, decision.to, decision.reviewer, decision.note?.slice(0, 500) ?? null],
  );
  return { from: current.review_status, to: decision.to };
}

export type DeletionReason = 'opt_out' | 'deletion_request';

/**
 * Opt-out / erasure: suppresses the place_id (so reruns never re-create it),
 * records the request, and deletes the lead with its cached Places content.
 * The suppression row and audit events hold only place_id and the reason.
 */
export async function deleteLeadByPlaceId(
  client: ClientBase,
  request: { placeId: string; reason: DeletionReason; recordedBy: string },
): Promise<{ deleted: boolean }> {
  if (!OPERATOR_REF.test(request.recordedBy)) throw new LeadReviewError('recordedBy must be an operator reference');
  await client.query(
    `insert into sales.lead_suppressions (source, place_id, reason, recorded_by)
     values ('google_places', $1, $2, $3) on conflict (source, place_id) do nothing`,
    [request.placeId, request.reason, request.recordedBy],
  );
  await client.query(
    `insert into sales.lead_events (actor_type, actor_ref, action, place_id, result, metadata)
     values ('operator', $1, 'lead.deletion_requested', $2, 'success', $3::jsonb)`,
    [request.recordedBy, request.placeId, JSON.stringify({ reason: request.reason })],
  );
  const result = await client.query(`delete from sales.leads where source = 'google_places' and place_id = $1`, [request.placeId]);
  return { deleted: (result.rowCount ?? 0) > 0 };
}

/** Deletes every cached Places row past its expiry; durable lead rows remain. */
export async function purgeExpiredPlaceCache(client: ClientBase, now: Date = new Date()): Promise<number> {
  const { rows: [r] } = await client.query<{ purged: number }>(`select sales.purge_expired_place_cache($1) as purged`, [now]);
  return r?.purged ?? 0;
}
