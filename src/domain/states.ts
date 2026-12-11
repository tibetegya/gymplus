// Explicit state vocabularies. These mirror the Postgres enums and
// private.is_allowed_transition() in supabase/migrations/*_w1_foundation.sql;
// tests/db/states-contract.test.ts fails if the two drift apart.

export const GYM_ROLES = ['owner', 'admin', 'staff', 'trainer', 'member'] as const;
export type GymRole = (typeof GYM_ROLES)[number];

export const MEMBERSHIP_STATUSES = ['invited', 'active', 'suspended', 'ended'] as const;
export type MembershipStatus = (typeof MEMBERSHIP_STATUSES)[number];

export const ENTITLEMENT_STATUSES = ['pending', 'active', 'grace', 'expired', 'suspended', 'cancelled'] as const;
export type EntitlementStatus = (typeof ENTITLEMENT_STATUSES)[number];

/** Provider-independent; payment-provider adapters map their own states onto these. */
export const TRANSACTION_STATUSES = ['pending', 'paid', 'failed', 'refunded', 'void'] as const;
export type TransactionStatus = (typeof TRANSACTION_STATUSES)[number];

export const DEVICE_STATUSES = ['pending', 'trusted', 'revoked'] as const;
export type DeviceStatus = (typeof DEVICE_STATUSES)[number];

export const AUDIT_RESULTS = ['success', 'denied', 'error'] as const;
export type AuditResult = (typeof AUDIT_RESULTS)[number];

export type TransitionKind = 'membership' | 'entitlement' | 'transaction' | 'device';

export const TRANSITIONS = {
  membership: {
    invited: ['active', 'ended'],
    active: ['suspended', 'ended'],
    suspended: ['active', 'ended'],
    ended: [],
  },
  entitlement: {
    pending: ['active', 'cancelled'],
    active: ['grace', 'expired', 'suspended', 'cancelled'],
    grace: ['active', 'expired', 'cancelled'],
    suspended: ['active', 'expired', 'cancelled'],
    expired: ['active', 'cancelled'],
    cancelled: [],
  },
  transaction: {
    pending: ['paid', 'failed', 'void'],
    paid: ['refunded'],
    failed: [],
    refunded: [],
    void: [],
  },
  device: {
    pending: ['trusted', 'revoked'],
    trusted: ['revoked'],
    revoked: [],
  },
} as const satisfies {
  membership: Record<MembershipStatus, readonly MembershipStatus[]>;
  entitlement: Record<EntitlementStatus, readonly EntitlementStatus[]>;
  transaction: Record<TransactionStatus, readonly TransactionStatus[]>;
  device: Record<DeviceStatus, readonly DeviceStatus[]>;
};

export function canTransition(kind: TransitionKind, from: string, to: string): boolean {
  if (from === to) return true;
  const table = TRANSITIONS[kind] as Record<string, readonly string[]>;
  return table[from]?.includes(to) ?? false;
}

/** Entitlement states that grant access (also requires an in-window date server-side). */
export const ACCESS_GRANTING_ENTITLEMENTS: readonly EntitlementStatus[] = ['active', 'grace'];

/** Roles that may operate the front desk / read gym-wide member data. */
export const STAFF_ROLES: readonly GymRole[] = ['owner', 'admin', 'staff'];
