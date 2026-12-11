// Human review state for sales leads. Mirrors sales.lead_review_status and
// sales.is_allowed_review_transition() in
// supabase/migrations/*_p1_sales_leads.sql (tests/db/leads-pipeline.test.ts
// fails if they drift). There is no "contacted" state: P1 never sends outreach,
// and "approved" only means a human judged the lead worth a manual follow-up.
// Review state is sales data, never a gym/member authorization grant.

export const LEAD_REVIEW_STATUSES = ['pending_review', 'approved', 'rejected', 'do_not_contact'] as const;
export type LeadReviewStatus = (typeof LEAD_REVIEW_STATUSES)[number];

export const LEAD_REVIEW_TRANSITIONS: Record<LeadReviewStatus, readonly LeadReviewStatus[]> = {
  pending_review: ['approved', 'rejected', 'do_not_contact'],
  approved: ['pending_review', 'rejected', 'do_not_contact'],
  rejected: ['pending_review', 'do_not_contact'],
  do_not_contact: [],
};

export function canTransitionReview(from: LeadReviewStatus, to: LeadReviewStatus): boolean {
  return LEAD_REVIEW_TRANSITIONS[from].includes(to);
}

/** Fixed review reason codes (sales.leads.review_reason). No free text is stored. */
export const LEAD_REVIEW_REASONS = [
  'good_fit', 'needs_more_info', 'not_a_gym', 'closed', 'duplicate', 'out_of_area', 'requested_no_contact', 'other',
] as const;
export type LeadReviewReason = (typeof LEAD_REVIEW_REASONS)[number];
