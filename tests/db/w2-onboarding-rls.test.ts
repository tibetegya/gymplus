// W2 tables follow the W1 pattern: RLS on, tenant-scoped reads, server-only
// writes, token digests unreadable by any client role. Rolled back like W1.
import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import {
  anon, as, GYM_A, GYM_B, M, PERMISSION_DENIED, rejects, rows, RLS_VIOLATION, service, switchTo, U, user,
} from '../helpers/db.ts';

const HASH_A = 'A'.repeat(43);
const HASH_B = 'B'.repeat(43);

async function seedTokens(c: import('pg').ClientBase) {
  await switchTo(c, service);
  await c.query(`insert into public.gym_join_tokens (gym_id, token_hash) values ($1, $2), ($3, $4)`, [GYM_A, HASH_A, GYM_B, HASH_B]);
}

describe('gym_join_tokens', () => {
  test('owners/admins see only their own gym’s token metadata; nobody else sees any', async () => {
    for (const [actor, expected] of [[U.ownerA, [GYM_A]], [U.adminB, [GYM_B]], [U.staffA, []], [U.memberA, []], [U.outsider, []]] as const) {
      await as(service, async (c) => {
        await seedTokens(c);
        await switchTo(c, user(actor));
        const r = await c.query<{ gym_id: string }>('select gym_id, status from public.gym_join_tokens');
        assert.deepEqual(r.rows.map((x) => x.gym_id), expected, actor);
        const filtered = await c.query('select 1 from public.gym_join_tokens where gym_id <> all($1::uuid[])', [expected]);
        assert.equal(filtered.rowCount, 0);
      });
    }
  });

  test('the token digest column is not readable by clients, even owners', async () => {
    await rejects(user(U.ownerA), 'select token_hash from public.gym_join_tokens', [], '42501', PERMISSION_DENIED);
    await rejects(user(U.ownerA), 'select * from public.gym_join_tokens', [], '42501', PERMISSION_DENIED);
    await rejects(anon, 'select id from public.gym_join_tokens', [], '42501', PERMISSION_DENIED);
  });

  test('clients cannot create, rotate or revoke tokens directly', async () => {
    await rejects(user(U.ownerA), `insert into public.gym_join_tokens (gym_id, token_hash) values ($1, $2)`, [GYM_A, HASH_A], '42501', PERMISSION_DENIED);
    await rejects(user(U.ownerA), `update public.gym_join_tokens set status = 'revoked'`, [], '42501', PERMISSION_DENIED);
  });

  test('one active token per gym; rotated/revoked are terminal; identity is immutable', async () => {
    await as(service, async (c) => {
      await seedTokens(c);
      await assert.rejects(c.query(`insert into public.gym_join_tokens (gym_id, token_hash) values ($1, $2)`, [GYM_A, 'C'.repeat(43)]), /gym_join_tokens_one_active/);
    });
    await as(service, async (c) => {
      await seedTokens(c);
      const r = await c.query(`update public.gym_join_tokens set status = 'rotated' where token_hash = $1 returning rotated_at`, [HASH_A]);
      assert.ok(r.rows[0].rotated_at);
      await assert.rejects(c.query(`update public.gym_join_tokens set status = 'active' where token_hash = $1`, [HASH_A]), /rotated -> active/);
    });
    await as(service, async (c) => {
      await seedTokens(c);
      await assert.rejects(c.query(`update public.gym_join_tokens set gym_id = $1 where token_hash = $2`, [GYM_B, HASH_A]), /immutable/);
    });
  });

  test('token lifecycle is audited without the digest', async () => {
    await as(service, async (c) => {
      await seedTokens(c);
      const a = await c.query(`select metadata::text as m from public.audit_events where action = 'gym_join_token.created' and gym_id = $1`, [GYM_A]);
      assert.equal(a.rowCount, 1);
      assert.ok(!a.rows[0].m.includes(HASH_A));
    });
  });
});

describe('gym_onboarding_settings', () => {
  test('members read only their own gym’s settings', async () => {
    for (const [actor, expected] of [[U.memberA, [GYM_A]], [U.memberB, [GYM_B]], [U.outsider, []], [U.dual, [GYM_A]]] as const) {
      const r = await rows<{ gym_id: string }>(user(actor), 'select gym_id from public.gym_onboarding_settings order by gym_id');
      assert.deepEqual(r.map((x) => x.gym_id), expected, actor);
    }
  });

  test('admins update only their gym’s settings; members and staff cannot', async () => {
    await as(user(U.adminA), async (c) => {
      const r = await c.query(`update public.gym_onboarding_settings set device_switch_limit = 3 returning gym_id`);
      assert.deepEqual(r.rows.map((x) => x.gym_id), [GYM_A]);
    });
    for (const actor of [U.memberA, U.staffA]) {
      await as(user(actor), async (c) => {
        assert.equal((await c.query(`update public.gym_onboarding_settings set directory_listed = false`)).rowCount, 0);
      });
    }
    await rejects(user(U.adminA), `update public.gym_onboarding_settings set gym_id = $1`, [GYM_B], '42501', PERMISSION_DENIED);
  });
});

describe('device_switches', () => {
  async function seedSwitch(c: import('pg').ClientBase) {
    await switchTo(c, service);
    const d = await c.query<{ id: string }>(
      `insert into public.device_registrations (gym_id, membership_id, device_key_hash) values ($1, $2, 'switchFixtureHash0000001') returning id`,
      [GYM_B, M.memberB],
    );
    await c.query(`insert into public.device_switches (gym_id, membership_id, to_device_id, method) values ($1, $2, $3, 'staff_recovery')`, [GYM_B, M.memberB, d.rows[0]!.id]);
  }

  test('visible to the member and their gym’s staff only', async () => {
    for (const [actor, n] of [[U.memberB, 1], [U.adminB, 1], [U.memberA, 0], [U.adminA, 0], [U.outsider, 0]] as const) {
      await as(service, async (c) => {
        await seedSwitch(c);
        await switchTo(c, user(actor));
        assert.equal((await c.query('select 1 from public.device_switches')).rowCount, n, actor);
      });
    }
  });

  test('append-only for everyone, and clients cannot write it', async () => {
    await rejects(user(U.adminB), `insert into public.device_switches (gym_id, membership_id, to_device_id, method) values ($1, $2, $3, 'self_service')`, [GYM_B, M.memberB, 'b4000000-0000-4000-8000-000000000004'], '42501', PERMISSION_DENIED);
    await as(service, async (c) => {
      await seedSwitch(c);
      await assert.rejects(c.query(`update public.device_switches set over_limit = false`), /append-only|permission denied/);
    });
    await as(service, async (c) => {
      await seedSwitch(c);
      await assert.rejects(c.query(`delete from public.device_switches`), /permission denied|append-only/);
    });
  });

  test('a switch cannot pair one gym with another gym’s membership', async () => {
    await as(service, async (c) => {
      await assert.rejects(
        c.query(`insert into public.device_switches (gym_id, membership_id, to_device_id, method) values ($1, $2, $3, 'self_service')`, [GYM_A, M.memberB, 'b4000000-0000-4000-8000-000000000004']),
        /device_switches_membership_fk/,
      );
    });
  });

  test('over-limit switches must carry a reason', async () => {
    await as(service, async (c) => {
      await assert.rejects(
        c.query(`insert into public.device_switches (gym_id, membership_id, to_device_id, method, over_limit) values ($1, $2, $3, 'staff_recovery', true)`, [GYM_B, M.memberB, 'b4000000-0000-4000-8000-000000000004']),
        /device_switches_override_has_reason/,
      );
    });
  });
});

describe('rate limiter is server-only', () => {
  test('clients cannot call or read the limiter', async () => {
    await rejects(user(U.memberA), `select private.rate_limit_hit('x:aaaaaaaaaaaaaaaaaaaa', 1, 1)`, [], '42501', PERMISSION_DENIED);
    await rejects(anon, `select private.rate_limit_peek('x:aaaaaaaaaaaaaaaaaaaa', 1, 1)`, [], '42501', PERMISSION_DENIED);
    await rejects(user(U.memberA), `select * from private.rate_limit_counters`, [], '42501', PERMISSION_DENIED);
    await rejects(service, `select * from private.rate_limit_counters`, [], '42501', PERMISSION_DENIED);
  });

  test('service role counts hits within an anchored window', async () => {
    await as(service, async (c) => {
      const hit = async () =>
        (await c.query<{ retry_after: number; hits: number }>(`select retry_after, hits from private.rate_limit_hit('t:bbbbbbbbbbbbbbbbbbbb', 2, 60)`)).rows[0]!;
      assert.deepEqual([await hit(), await hit()], [{ retry_after: 0, hits: 1 }, { retry_after: 0, hits: 2 }]);
      const third = await hit();
      assert.ok(third.retry_after > 0 && third.hits === 3);
      const peek = await c.query<{ r: number }>(`select private.rate_limit_peek('t:bbbbbbbbbbbbbbbbbbbb', 2, 60) as r`);
      assert.ok(peek.rows[0]!.r > 0);
    });
  });
});

describe('device_pairings is server-only', () => {
  test('no client role can read or write pairing codes', async () => {
    await rejects(user(U.memberA), 'select device_id from public.device_pairings', [], '42501', PERMISSION_DENIED);
    await rejects(user(U.ownerA), 'select device_id from public.device_pairings', [], '42501', PERMISSION_DENIED);
    await rejects(anon, 'select device_id from public.device_pairings', [], '42501', PERMISSION_DENIED);
    await rejects(
      user(U.memberA),
      `insert into public.device_pairings (device_id, gym_id, membership_id, code_hash, expires_at) values ($1, $2, $3, $4, now() + interval '1 hour')`,
      ['a4000000-0000-4000-8000-000000000004', GYM_A, M.memberA, 'A'.repeat(43)],
      '42501',
      PERMISSION_DENIED,
    );
  });
});

describe('device_switches keeps history (restrict, not cascade)', () => {
  test('a device referenced by the ledger cannot be hard-deleted, even by the service role', async () => {
    await as(service, async (c) => {
      const d = await c.query<{ id: string }>(
        `insert into public.device_registrations (gym_id, membership_id, device_key_hash) values ($1, $2, 'restrictFixtureHash00001') returning id`,
        [GYM_B, M.memberB],
      );
      await c.query(`insert into public.device_switches (gym_id, membership_id, to_device_id, method) values ($1, $2, $3, 'staff_recovery')`, [GYM_B, M.memberB, d.rows[0]!.id]);
      await assert.rejects(c.query('delete from public.device_registrations where id = $1', [d.rows[0]!.id]), /violates foreign key constraint/);
    });
  });
});

describe('W1 contracts unchanged', () => {
  test('member device self-registration still works under the W1 policy (pending only)', async () => {
    await rejects(user(U.memberA), `insert into public.device_registrations (gym_id, membership_id, device_key_hash, status) values ($1, $2, 'w2CompatDeviceHash000001', 'trusted')`, [GYM_A, M.memberA], '42501', RLS_VIOLATION);
  });
});
