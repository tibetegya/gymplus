// SERVER-ONLY. Human review, opt-out/deletion and retention operations for
// P1 sales leads. `client` must run as service_role (see withCaller).
//
// Trust boundary: `reviewer` / `recordedBy` must be an ACTIVE row in
// sales.operators, which only the database owner can manage; the database
// rejects anything else, and operator audit events are written only by
// triggers / SECURITY DEFINER functions (service_role cannot insert
// lead_events). The calling server route is responsible for authenticating
// the human and passing their own operator reference.
//
// None of these operations contacts the business: "approved" only records a
// human decision; any follow-up is manual and outside this system.
import type { ClientBase } from 'pg';
import { canTransitionReview, type LeadReviewReason, type LeadReviewStatus, LEAD_REVIEW_REASONS } from '../../domain/leads/review.ts';

const OPERATOR_REF = /^[A-Za-z0-9._:@-]{1,128}$/;

export class LeadReviewError extends Error {}

export interface ReviewDecision {
  leadId: string;
  to: LeadReviewStatus;
  /** Active sales-operator reference (sales.operators; not a gym membership). */
  reviewer: string;
  /** Fixed reason code; free-text notes are deliberately not stored. */
  reason?: LeadReviewReason | null;
}

export async function setLeadReview(client: ClientBase, decision: ReviewDecision): Promise<{ from: LeadReviewStatus; to: LeadReviewStatus }> {
  if (!OPERATOR_REF.test(decision.reviewer)) throw new LeadReviewError('reviewer must be an operator reference');
  if (decision.reason != null && !(LEAD_REVIEW_REASONS as readonly string[]).includes(decision.reason)) {
    throw new LeadReviewError('reason must be one of the fixed review reason codes');
  }
  const { rows: [current] } = await client.query<{ review_status: LeadReviewStatus }>(
    `select review_status from sales.leads where id = $1 for update`,
    [decision.leadId],
  );
  if (!current) throw new LeadReviewError('lead not found');
  if (!canTransitionReview(current.review_status, decision.to)) {
    throw new LeadReviewError(`invalid review transition ${current.review_status} -> ${decision.to}`);
  }
  await client.query(
    `update sales.leads set review_status = $2, reviewed_by = $3, review_reason = $4 where id = $1`,
    [decision.leadId, decision.to, decision.reviewer, decision.reason ?? null],
  );
  return { from: current.review_status, to: decision.to };
}

export type DeletionReason = 'opt_out' | 'deletion_request';

/**
 * Opt-out / erasure via sales.request_lead_deletion(): suppresses the place_id
 * (so reruns never re-create it), records the request, and deletes the lead
 * with its cached Places content. Suppression and audit hold only place_id,
 * reason and operator reference.
 */
export async function deleteLeadByPlaceId(
  client: ClientBase,
  request: { placeId: string; reason: DeletionReason; recordedBy: string },
): Promise<{ deleted: boolean }> {
  if (!OPERATOR_REF.test(request.recordedBy)) throw new LeadReviewError('recordedBy must be an operator reference');
  const { rows: [r] } = await client.query<{ deleted: boolean }>(
    `select sales.request_lead_deletion($1, $2, $3) as deleted`,
    [request.placeId, request.reason, request.recordedBy],
  );
  return { deleted: r?.deleted ?? false };
}

/** Deletes every cached Places row past its expiry; durable lead rows remain. */
export async function purgeExpiredPlaceCache(client: ClientBase, now?: Date): Promise<number> {
  const { rows: [r] } = await client.query<{ purged: number }>(
    now ? `select sales.purge_expired_place_cache($1) as purged` : `select sales.purge_expired_place_cache() as purged`,
    now ? [now] : [],
  );
  return r?.purged ?? 0;
}
