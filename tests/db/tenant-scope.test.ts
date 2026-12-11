// Tenant scope is derived from authenticated membership; a client-supplied
// gym id is only a selector and can never widen access.
import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import { recordAuditEvent } from '../../src/server/audit.ts';
import { withCaller } from '../../src/server/db-context.ts';
import { resolveTenantScope, TenantAccessError, type TenantDenialReason } from '../../src/server/tenant-scope.ts';
import { GYM_A, GYM_B, M, pool, U } from '../helpers/db.ts';

async function resolve(userId: string | null, requestedGymId?: string) {
  const client = await pool.connect();
  try {
    return await resolveTenantScope(client, userId, { requestedGymId });
  } finally {
    client.release();
  }
}

async function denied(userId: string | null, requestedGymId: string | undefined, reason: TenantDenialReason) {
  await assert.rejects(resolve(userId, requestedGymId), (e: unknown) => e instanceof TenantAccessError && e.reason === reason);
}

describe('resolveTenantScope', () => {
  test('derives the gym and role from the single active membership', async () => {
    assert.deepEqual(await resolve(U.adminA), { gymId: GYM_A, membershipId: M.adminA, role: 'admin' });
    assert.deepEqual(await resolve(U.memberB), { gymId: GYM_B, membershipId: M.memberB, role: 'member' });
  });

  test('a matching client gym id is accepted only as a selector', async () => {
    assert.deepEqual(await resolve(U.adminA, GYM_A), { gymId: GYM_A, membershipId: M.adminA, role: 'admin' });
  });

  test('a client gym id for another tenant is denied', async () => {
    await denied(U.adminA, GYM_B, 'not_a_member_of_requested_gym');
    await denied(U.memberB, GYM_A, 'not_a_member_of_requested_gym');
  });

  test('ended memberships do not count; dual user cannot select the gym they left', async () => {
    assert.equal((await resolve(U.dual)).gymId, GYM_A);
    await denied(U.dual, GYM_B, 'not_a_member_of_requested_gym');
  });

  test('no membership / unauthenticated are denied', async () => {
    await denied(U.outsider, undefined, 'no_active_membership');
    await denied(U.outsider, GYM_A, 'no_active_membership');
    await denied(null, GYM_A, 'unauthenticated');
  });

  test('a user active in two gyms must choose; scope is never guessed', async () => {
    await denied(U.multi, undefined, 'ambiguous_tenant');
    assert.deepEqual(await resolve(U.multi, GYM_A), { gymId: GYM_A, membershipId: M.multiA, role: 'member' });
    assert.deepEqual(await resolve(U.multi, GYM_B), { gymId: GYM_B, membershipId: M.multiB, role: 'trainer' });
  });

  test('denials can be audited by the caller', async () => {
    const reasons: TenantDenialReason[] = [];
    const client = await pool.connect();
    try {
      await assert.rejects(
        resolveTenantScope(client, U.adminA, {
          requestedGymId: GYM_B,
          onDenied: async (reason) => {
            reasons.push(reason);
            await withCaller(client, { kind: 'service' }, (c) =>
              recordAuditEvent(c, { gymId: null, actorUserId: U.adminA, action: 'tenant.access_denied', result: 'denied', reason }),
              { rollback: true },
            );
          },
        }),
        TenantAccessError,
      );
    } finally {
      client.release();
    }
    assert.deepEqual(reasons, ['not_a_member_of_requested_gym']);
  });

  test('the userId argument cannot be used to impersonate: queries run as that user’s own RLS identity', async () => {
    // Resolving as gym A admin never yields gym B, regardless of requested id.
    for (const gym of [GYM_A, GYM_B]) {
      const r = await resolve(U.adminA, gym).catch((e: TenantAccessError) => e.reason);
      if (typeof r === 'string') assert.equal(r, 'not_a_member_of_requested_gym');
      else assert.equal(r.gymId, GYM_A);
    }
  });
});
