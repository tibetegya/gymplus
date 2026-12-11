// W4 reception access contracts shared by the server, the receptionist tablet
// and the member PWA. Client-safe: no secrets, no environment access, no ids.
import type { DeviceDenialReason } from './onboarding.ts';

/**
 * Reception challenge shown as a QR on the receptionist tablet: prefix + 256
 * random bits (base64url). Server-issued, single-use, valid for seconds. A
 * static printed QR, a screenshot or the member's live pass is never accepted
 * in its place.
 */
export const CHALLENGE_PATTERN = /^gpc_[A-Za-z0-9_-]{43}$/;
/** Client-generated retry key for one check-in attempt (e.g. 128 random bits, base64url). */
export const CHECK_IN_IDEMPOTENCY_KEY_PATTERN = /^[A-Za-z0-9_-]{16,64}$/;

/** Default and allowed challenge lifetimes (seconds). The database caps it at 120. */
export const CHALLENGE_TTL_SECONDS = 30;
export const CHALLENGE_TTL_RANGE = { min: 5, max: 120 } as const;

/** Builds the tablet QR payload. The challenge travels in the fragment, never in server logs. */
export function challengeUrl(appOrigin: string, challenge: string): string {
  return `${appOrigin.replace(/\/+$/, '')}/check-in#${challenge}`;
}

/** Extracts a challenge from what the member's camera read (URL or bare token). */
export function parseScannedChallenge(scanned: unknown): string | null {
  if (typeof scanned !== 'string' || scanned.length > 300) return null;
  const candidate = scanned.includes('#') ? scanned.slice(scanned.lastIndexOf('#') + 1) : scanned.trim();
  return CHALLENGE_PATTERN.test(candidate) ? candidate : null;
}

// ---------------------------------------------------------------------------
// Decision vocabulary (mirrors access_decisions.reason and
// private.access_check_in() in supabase/migrations/*_w4_reception_access.sql)
// ---------------------------------------------------------------------------

/** Denials that are recorded as a decision and shown on the receptionist tablet. */
export const ACCESS_DENIAL_REASONS = [
  'tenant_mismatch',
  'membership_inactive',
  'role_not_eligible',
  'no_device_presented',
  'device_not_registered',
  'device_pending_approval',
  'device_revoked',
  'device_mismatch',
  'entitlement_expired',
  'no_entitlement',
] as const satisfies readonly (string | DeviceDenialReason)[];
export type AccessDenialReason = (typeof ACCESS_DENIAL_REASONS)[number];

/** Rejections of the challenge itself: no decision row, no tablet event, audited only. */
export const CHALLENGE_REJECTIONS = ['invalid_challenge', 'challenge_expired', 'challenge_used', 'idempotency_key_reused'] as const;
export type ChallengeRejection = (typeof CHALLENGE_REJECTIONS)[number];

export type AccessNextAction =
  | 'enter'
  | 'rescan'
  | 'renew_at_reception'
  | 'approve_device'
  | 'register_device'
  | 'see_reception'
  | 'use_own_gym';

export const NEXT_ACTION_FOR: Record<AccessDenialReason | ChallengeRejection, AccessNextAction> = {
  tenant_mismatch: 'use_own_gym',
  membership_inactive: 'see_reception',
  role_not_eligible: 'see_reception',
  no_device_presented: 'register_device',
  device_not_registered: 'register_device',
  device_pending_approval: 'approve_device',
  device_revoked: 'register_device',
  device_mismatch: 'approve_device',
  entitlement_expired: 'renew_at_reception',
  no_entitlement: 'renew_at_reception',
  invalid_challenge: 'rescan',
  challenge_expired: 'rescan',
  challenge_used: 'rescan',
  idempotency_key_reused: 'rescan',
};

export function nextActionFor(reason: AccessDenialReason | ChallengeRejection | null): AccessNextAction {
  return reason === null ? 'enter' : NEXT_ACTION_FOR[reason];
}

/** Member-facing copy: every denied state names the next step. */
export const ACCESS_MEMBER_COPY: Record<AccessDenialReason | ChallengeRejection, string> = {
  tenant_mismatch: 'This reception code belongs to a different gym. Switch to that gym in the app, or check in at your own gym.',
  membership_inactive: 'Your membership here is not active. Please see reception.',
  role_not_eligible: 'Staff and trainer access is handled by the gym, not the member pass. Please see reception.',
  no_device_presented: 'This browser is not set up for check-in. Register this device first.',
  device_not_registered: 'This device is not registered. Register it, then approve it from your phone or at reception.',
  device_pending_approval: 'This device is waiting for approval. Show its pairing code at reception or approve it from your phone.',
  device_revoked: 'This device was removed from your account. Register a new device at reception.',
  device_mismatch: 'Check-in is linked to your other device. Use that phone, or approve this one at reception.',
  entitlement_expired: 'Your membership has expired. Renew at reception to continue.',
  no_entitlement: 'You do not have an active plan yet. Choose a plan at reception.',
  invalid_challenge: 'That code is not a live reception code. Scan the code on the reception screen.',
  challenge_expired: 'That reception code has expired. Scan the new code on the reception screen.',
  challenge_used: 'That reception code was already used. Scan the new code on the reception screen.',
  idempotency_key_reused: 'Something went wrong with that scan. Scan the reception code again.',
};

/** Receptionist-facing copy for the tablet. */
export const ACCESS_RECEPTION_COPY: Record<AccessDenialReason | 'granted', string> = {
  granted: 'Checked in',
  tenant_mismatch: 'Not a member of this gym',
  membership_inactive: 'Membership not active — check the account',
  role_not_eligible: 'Staff/trainer account — not a member pass',
  no_device_presented: 'No registered device — help them register',
  device_not_registered: 'Unregistered device — help them register',
  device_pending_approval: 'New device waiting — verify ID, approve with its pairing code',
  device_revoked: 'Removed device — set up a new device',
  device_mismatch: 'Different phone — verify ID before approving this device',
  entitlement_expired: 'Membership expired — offer renewal',
  no_entitlement: 'No active plan — offer a plan',
};

/**
 * The ONLY data the receptionist tablet receives per decision (realtime and
 * catch-up feed alike): no user/membership id, phone, email or device data.
 */
export interface ReceptionEvent {
  id: string;
  deskRef: string;
  decision: 'granted' | 'denied';
  reason: AccessDenialReason | null;
  nextAction: AccessNextAction;
  /** First name + last initial ("Grace A."); null for another gym's member. */
  memberDisplayName: string | null;
  /** Latest entitlement end date (YYYY-MM-DD) for renewal help; null when unknown. */
  entitlementExpiresOn: string | null;
  occurredAt: string;
}

export const RECEPTION_EVENT_KEYS = [
  'id', 'deskRef', 'decision', 'reason', 'nextAction', 'memberDisplayName', 'entitlementExpiresOn', 'occurredAt',
] as const satisfies readonly (keyof ReceptionEvent)[];

/** What the member app shows after a scan. */
export interface CheckInResult {
  decision: 'granted' | 'denied';
  reason: AccessDenialReason | ChallengeRejection | null;
  nextAction: AccessNextAction;
  message: string;
  /** true when this answers a retry of an already-decided attempt (no new check-in). */
  replayed: boolean;
  decidedAt: string | null;
}

// ---------------------------------------------------------------------------
// Live pass (usability signal only — the server never accepts it as proof)
// ---------------------------------------------------------------------------

/** The visible pass code rotates every PASS_WINDOW_SECONDS. */
export const PASS_WINDOW_SECONDS = 15;
export const PASS_CODE_ALPHABET = 'ABCDEFGHJKMNPQRSTVWXYZ23456789';

export interface LivePass {
  /** Always false: the pass is a display, never an access credential. */
  authorizesEntry: false;
  gym: { name: string; primaryColor: string; accentColor: string; logoUrl: string | null };
  memberDisplayName: string | null;
  status: 'ready' | 'action_needed';
  /** What to fix before scanning, when status is action_needed. */
  nextAction: AccessNextAction;
  /**
   * Judged on the database's current_date (`evaluatedOn`, YYYY-MM-DD), the
   * same date the access decision uses; an entitlement is live through its
   * expiresOn day inclusive.
   */
  entitlement: { grantsAccess: boolean; expiresOn: string | null; evaluatedOn: string };
  deviceTrusted: boolean;
  /** Short rotating code + window: changes every PASS_WINDOW_SECONDS so screenshots look stale. */
  code: string;
  window: { startsAt: string; endsAt: string };
  serverTime: string;
}

/** "Grace Nakato Achieng" -> "Grace A." (mirrors private.reception_display_name). */
export function receptionDisplayName(fullName: string | null | undefined): string | null {
  const trimmed = (fullName ?? '').trim();
  if (!trimmed) return null;
  const first = trimmed.split(' ')[0]!;
  const last = trimmed.includes(' ') ? trimmed.slice(trimmed.search(/\s\S*$/) + 1) : '';
  return (last ? `${first} ${last.charAt(0).toUpperCase()}.` : first).slice(0, 60);
}
