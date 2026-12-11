// Regression for PR #7 review finding 1 (AC1): a gym admin must not be able to
// enrol an arbitrary user UUID, read that user's profile through a pending
// invitation, or force-activate it. Invitations are created by the server and
// only the invitee can accept or decline them.
import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import { as, GYM_A, GYM_B, PERMISSION_DENIED, rejects, rows, service, switchTo, U, user } from '../helpers/db.ts';

const PROFILE_B = `select full_name, phone_e164 from public.profiles where id = $1`;

/** Server-side invitation (the only creation path), returned for later probes. */
async function serverInvite(c: import('pg').ClientBase, gymId: string, userId: string): Promise<string> {
  await switchTo(c, service);
  const r = await c.query(
    `insert into public.gym_memberships (gym_id, user_id, role, status) values ($1, $2, 'member', 'invited') returning id`,
    [gymId, userId],
  );
  return r.rows[0].id;
}

describe('reviewed attack path: admin A vs. member B (arbitrary user UUID)', () => {
  test('step 1: admin A cannot see member B’s profile', async () => {
    assert.deepEqual(await rows(user(U.adminA), PROFILE_B, [U.memberB]), []);
  });

  test('step 2: admin A cannot insert a membership for member B (any status, any gym)', async () => {
    for (const status of ['invited', 'active']) {
      await rejects(
        user(U.adminA),
        `insert into public.gym_memberships (gym_id, user_id, role, status) values ($1, $2, 'member', $3)`,
        [GYM_A, U.memberB, status],
        '42501',
        PERMISSION_DENIED,
      );
    }
  });

  test('step 3: even with a server-created invitation, admin A cannot read member B’s profile', async () => {
    await as(service, async (c) => {
      await serverInvite(c, GYM_A, U.memberB);
      for (const actor of [U.adminA, U.ownerA, U.staffA]) {
        await switchTo(c, user(actor));
        const r = await c.query(PROFILE_B, [U.memberB]);
        assert.equal(r.rowCount, 0, `${actor} read an invitee profile before acceptance`);
      }
    });
  });

  test('step 4: admin/owner cannot force-activate (or otherwise modify) a pending invitation', async () => {
    await as(service, async (c) => {
      const id = await serverInvite(c, GYM_A, U.memberB);
      for (const actor of [U.adminA, U.ownerA]) {
        await switchTo(c, user(actor));
        const up = await c.query(`update public.gym_memberships set status = 'active' where id = $1`, [id]);
        assert.equal(up.rowCount, 0, `${actor} force-activated an invitation`);
        const byUser = await c.query(
          `update public.gym_memberships set status = 'active' where user_id = $1 and gym_id = $2`,
          [U.memberB, GYM_A],
        );
        assert.equal(byUser.rowCount, 0);
        const role = await c.query(`update public.gym_memberships set role = 'trainer' where id = $1`, [id]);
        assert.equal(role.rowCount, 0);
      }
      await switchTo(c, service);
      const [row] = (await c.query(`select status from public.gym_memberships where id = $1`, [id])).rows;
      assert.equal(row.status, 'invited');
    });
  });

  test('step 4b: admin cannot accept the invitation on the invitee’s behalf via the RPC', async () => {
    await as(service, async (c) => {
      const id = await serverInvite(c, GYM_A, U.memberB);
      await switchTo(c, user(U.adminA));
      await assert.rejects(c.query(`select public.respond_to_gym_invitation($1, true)`, [id]), /no pending invitation/);
    });
  });

  test('consequence: member B’s tenant scope is unchanged while the invitation is pending', async () => {
    await as(service, async (c) => {
      await serverInvite(c, GYM_A, U.memberB);
      await switchTo(c, user(U.memberB));
      // Same predicate resolveTenantScope uses: live memberships only.
      const live = await c.query(
        `select gym_id from public.gym_memberships
          where user_id = auth.uid() and status = 'active'
            and starts_on <= current_date and (ends_on is null or ends_on >= current_date)`,
      );
      assert.deepEqual(live.rows.map((r) => r.gym_id), [GYM_B]);
      const gyms = await c.query(`select id from public.gyms`);
      assert.deepEqual(gyms.rows.map((g) => g.id), [GYM_B], 'a pending invitation grants no access to gym A');
    });
  });
});

describe('invitee consent path (W2 contract)', () => {
  test('the invitee accepts their own invitation; only then do staff see the profile', async () => {
    await as(service, async (c) => {
      const id = await serverInvite(c, GYM_A, U.outsider);
      await switchTo(c, user(U.outsider));
      const r = await c.query(`select public.respond_to_gym_invitation($1, true) as status`, [id]);
      assert.equal(r.rows[0].status, 'active');
      const gyms = await c.query(`select id from public.gyms`);
      assert.deepEqual(gyms.rows.map((g) => g.id), [GYM_A]);
      await switchTo(c, user(U.staffA));
      const p = await c.query(`select id from public.profiles where id = $1`, [U.outsider]);
      assert.equal(p.rowCount, 1);
      await switchTo(c, service);
      const a = await c.query(
        `select actor_type, actor_user_id, actor_role, metadata->'status' as s from public.audit_events
          where target_id = $1 and action = 'gym_membership.status_changed'`,
        [id],
      );
      assert.deepEqual(a.rows, [{ actor_type: 'user', actor_user_id: U.outsider, actor_role: 'member', s: { from: 'invited', to: 'active' } }]);
    });
  });

  test('the invitee can decline; a declined invitation cannot be re-accepted', async () => {
    await as(service, async (c) => {
      const id = await serverInvite(c, GYM_A, U.outsider);
      await switchTo(c, user(U.outsider));
      const r = await c.query(`select public.respond_to_gym_invitation($1, false) as status`, [id]);
      assert.equal(r.rows[0].status, 'ended');
      await assert.rejects(c.query(`select public.respond_to_gym_invitation($1, true)`, [id]), /no pending invitation/);
    });
  });

  test('a user cannot respond to someone else’s invitation, and anon cannot call the RPC', async () => {
    await as(service, async (c) => {
      const id = await serverInvite(c, GYM_A, U.outsider);
      await switchTo(c, user(U.memberB));
      await assert.rejects(c.query(`select public.respond_to_gym_invitation($1, true)`, [id]), /no pending invitation/);
    });
    await rejects({ kind: 'anon' }, `select public.respond_to_gym_invitation(gen_random_uuid(), true)`, [], '42501', PERMISSION_DENIED);
  });

  test('admins still manage accepted memberships in their own gym (suspend / reactivate / end)', async () => {
    await as(user(U.adminA), async (c) => {
      for (const s of ['suspended', 'active', 'ended']) {
        const r = await c.query(`update public.gym_memberships set status = $2 where user_id = $1 and gym_id = $3 returning status`, [U.memberA, s, GYM_A]);
        assert.equal(r.rows[0]?.status, s);
      }
    });
  });
});
