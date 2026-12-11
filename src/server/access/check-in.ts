// SERVER-ONLY. Member check-in: the only path that turns a scanned reception
// challenge into an access decision. All checks (challenge validity and
// single use, tenant, membership, role, trusted device, W1 entitlement) and
// all writes (decision, reception event, audit) happen atomically inside
// private.access_check_in(); this module only hashes the inputs.
import type { Pool } from 'pg';
import {
  ACCESS_MEMBER_COPY,
  nextActionFor,
  type AccessDenialReason,
  type ChallengeRejection,
  type CheckInResult,
} from '../../domain/access.ts';
import { DEVICE_SECRET_PATTERN } from '../../domain/onboarding.ts';
import { withService } from '../onboarding/common.ts';
import { hashDeviceSecret } from '../onboarding/devices.ts';
import { hashChallenge } from './challenges.ts';

export interface CheckInInput {
  userId: string;
  /** A syntactically valid challenge (see parseScannedChallenge). */
  challenge: string;
  /** Raw device secret from the x-gymplus-device header, if any. */
  deviceSecret: string | null | undefined;
  idempotencyKey: string;
  /** Gym the member app had selected, already authorised by W2 resolveScopeBySlug. */
  requestedGymId: string | null;
}

export interface CheckInOutcome {
  status: 'decided' | 'replayed' | 'rejected';
  result: CheckInResult;
  gymId: string | null;
}

interface Row {
  status: CheckInOutcome['status'];
  decision: 'granted' | 'denied' | null;
  reason: AccessDenialReason | ChallengeRejection | null;
  gym_id: string | null;
  decided_at: Date | null;
}

export async function checkIn(pool: Pool, input: CheckInInput): Promise<CheckInOutcome> {
  const deviceHash = input.deviceSecret && DEVICE_SECRET_PATTERN.test(input.deviceSecret) ? hashDeviceSecret(input.deviceSecret) : null;
  const row = await withService(pool, async (c) => (
    await c.query<Row>(
      `select status, decision, reason, gym_id, decided_at
         from private.access_check_in($1, $2, $3, $4, $5)`,
      [input.userId, hashChallenge(input.challenge), deviceHash, input.idempotencyKey, input.requestedGymId],
    )
  ).rows[0]!);
  const decision = row.status === 'rejected' ? 'denied' : row.decision!;
  return {
    status: row.status,
    gymId: row.gym_id,
    result: {
      decision,
      reason: row.reason,
      nextAction: nextActionFor(row.reason),
      message: row.reason === null ? 'Welcome in!' : ACCESS_MEMBER_COPY[row.reason],
      replayed: row.status === 'replayed',
      decidedAt: row.decided_at ? row.decided_at.toISOString() : null,
    },
  };
}
