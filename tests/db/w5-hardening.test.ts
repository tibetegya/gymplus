// W5 database hardening: catalog-wide privilege boundary, the new service-only
// ops functions (pilot metrics, retention purge, member erasure), and the
// reception_events guard that still blocks every mutation except erasure.
// Every test rolls back.
import assert from 'node:assert/strict';
import { createHash, randomBytes } from 'node:crypto';
import { describe, test } from 'node:test';
import type { ClientBase } from 'pg';
import { anon, as, DEV, GYM_A, GYM_B, M, PERMISSION_DENIED, rejects, rows, service, switchTo, U, user } from '../helpers/db.ts';

const DESK_A = 'a5000000-0000-4000-8000-000000000001';
const DEVICE_A = 'fixtureDeviceHashA0000004';
const UUID_RE = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i;

const nonceHash = () => createHash('sha256').update(randomBytes(32)).digest('base64url');
async function grantedCheckIn(c: ClientBase, userId: string = U.memberA, device: string = DEVICE_A): Promise<{ decision: string; reason: string | null; decision_id: string }> {
  const hash = nonceHash();
  await c.query('select * from private.access_issue_challenge($1, $2, $3, $4, $5)', [GYM_A, DESK_A, hash, 30, U.staffA]);
  return (await c.query('select * from private.access_check_in($1, $2, $3, $4, null)', [userId, hash, device, randomBytes(16).toString('base64url')])).rows[0];
}
async function asOwner(c: ClientBase, sql: string, params: unknown[] = []) {
  await c.query('reset role');
  const r = await c.query(sql, params);
  await switchTo(c, service);
  return r;
}

describe('catalog-wide privilege boundary', () => {
  test('anon can execute no function in public, private or sales', async () => {
    const fns = await rows<{ fn: string }>(service, `
      select n.nspname || '.' || p.proname as fn from pg_proc p join pg_namespace n on n.oid = p.pronamespace
       where n.nspname in ('public', 'private', 'sales') and has_function_privilege('anon', p.oid, 'EXECUTE') order by 1`);
    assert.deepEqual(fns, []);
  });

  test('authenticated clients can execute only the RLS helpers and the invitation RPC', async () => {
    const fns = await rows<{ fn: string }>(service, `
      select distinct n.nspname || '.' || p.proname as fn from pg_proc p join pg_namespace n on n.oid = p.pronamespace
       where n.nspname in ('public', 'private', 'sales') and has_function_privilege('authenticated', p.oid, 'EXECUTE') order by 1`);
    assert.deepEqual(fns.map((f) => f.fn), [
      'private.active_gym_ids',
      'private.can_assign_role',
      'private.can_view_profile',
      'private.has_gym_role',
      'private.my_active_membership_ids',
      'private.my_membership_ids',
      'public.respond_to_gym_invitation',
    ]);
  });

  test('W5 ops functions are service_role only', async () => {
    for (const caller of [anon, user(U.ownerA)]) {
      await rejects(caller, `select private.pilot_metrics($1, now() - interval '1 day', now())`, [GYM_A], '42501', PERMISSION_DENIED);
      await rejects(caller, `select private.purge_operational_state()`, [], '42501', PERMISSION_DENIED);
      await rejects(caller, `select private.erase_member_personal_data($1, 'TICKET-1')`, [U.memberA], '42501', PERMISSION_DENIED);
      await rejects(caller, `select private.lock_member($1)`, [U.memberA], '42501', PERMISSION_DENIED);
      await rejects(caller, `select private.erasure_status($1)`, [U.memberA], '42501', PERMISSION_DENIED);
      await rejects(caller, `select count(*) from private.erasure_tombstones`, [], '42501', PERMISSION_DENIED);
    }
  });

  test('erasure writes a PII-free tombstone that erasure_status and lock_member report', async () => {
    await as(service, async (c) => {
      const before = (await c.query(`select private.erasure_status($1) as s`, [U.memberA])).rows[0].s;
      assert.equal(before.tombstoned, false);
      assert.equal(before.profile_pii, true);
      assert.equal((await c.query(`select private.lock_member($1) as e`, [U.memberA])).rows[0].e, false);
      await c.query(`select private.erase_member_personal_data($1, 'DPR-2026-010')`, [U.memberA]);
      const after = (await c.query(`select private.erasure_status($1) as s`, [U.memberA])).rows[0].s;
      assert.deepEqual(after, {
        tombstoned: true, profile_pii: false, open_memberships: 0, live_entitlements: 0, usable_devices: 0, pairings: 0, reception_display_names: 0,
      });
      assert.equal((await c.query(`select private.lock_member($1) as e`, [U.memberA])).rows[0].e, true);
      const cols = (await asOwner(c, `select column_name from information_schema.columns where table_schema = 'private' and table_name = 'erasure_tombstones' order by ordinal_position`)).rows;
      assert.deepEqual(cols.map((r) => r.column_name), ['user_id', 'request_ref', 'erased_at']);
    });
  });

  test('every table in public, private and sales has RLS enabled and no client TRUNCATE/DELETE', async () => {
    const noRls = await rows<{ t: string }>(service, `
      select n.nspname || '.' || c.relname as t from pg_class c join pg_namespace n on n.oid = c.relnamespace
       where c.relkind = 'r' and n.nspname in ('public', 'private', 'sales') and not c.relrowsecurity order by 1`);
    assert.deepEqual(noRls, []);
    const del = await rows(service, `
      select table_schema, table_name, grantee, privilege_type from information_schema.role_table_grants
       where table_schema in ('public', 'private', 'sales') and grantee in ('anon', 'authenticated') and privilege_type in ('DELETE', 'TRUNCATE')`);
    assert.deepEqual(del, []);
  });
});

describe('pilot metrics (aggregates only)', () => {
  test('reports check-ins by decision and reason, scan latency and desk pace, with no identifiers', async () => {
    await as(service, async (c) => {
      await grantedCheckIn(c);
      const denied = await grantedCheckIn(c, U.expiredA, DEVICE_A);
      assert.equal(denied.reason, 'device_not_registered');
      const { rows: [r] } = await c.query(`select private.pilot_metrics($1, now() - interval '1 hour', now() + interval '1 hour') as m`, [GYM_A]);
      const m = r.m;
      assert.deepEqual([m.check_ins.granted, m.check_ins.denied, m.check_ins.members_admitted], [1, 1, 1]);
      assert.deepEqual(m.check_ins.denied_by_reason, { device_not_registered: 1 });
      assert.equal(m.desk.queued_check_ins, 1);
      assert.ok(m.check_ins.scan_to_decision_seconds_p50 >= 0);
      assert.deepEqual(Object.keys(m).sort(), ['check_ins', 'desk', 'devices', 'onboarding', 'window', 'workouts']);
      assert.doesNotMatch(JSON.stringify({ ...m, window: null }), UUID_RE);
      const { rows: [b] } = await c.query(`select private.pilot_metrics($1, now() - interval '1 hour', now() + interval '1 hour') as m`, [GYM_B]);
      assert.equal(b.m.check_ins.granted, 0, 'gym B metrics never count gym A activity');
    });
  });

  test('rejects empty, inverted or over-long windows', async () => {
    await rejects(service, `select private.pilot_metrics($1, now(), now())`, [GYM_A], '22023');
    await rejects(service, `select private.pilot_metrics($1, now(), now() - interval '1 day')`, [GYM_A], '22023');
    await rejects(service, `select private.pilot_metrics($1, now() - interval '500 days', now())`, [GYM_A], '22023');
  });
});

describe('operational retention purge', () => {
  test('deletes expired short-lived state only; consumed challenges and every ledger stay', async () => {
    await as(service, async (c) => {
      const granted = await grantedCheckIn(c);
      await asOwner(c, `insert into private.rate_limit_counters (bucket, window_start, hits) values
        ('wfive_old:AAAAAAAAAAAAAAAAAAAAAA', now() - interval '2 days', 3), ('wfive_new:BBBBBBBBBBBBBBBBBBBBBB', now(), 1)`);
      await asOwner(c, `insert into public.access_challenges (gym_id, desk_id, nonce_hash, issued_at, expires_at)
        values ($1, $2, $3, now() - interval '2 days', now() - interval '2 days' + interval '30 seconds')`, [GYM_A, DESK_A, nonceHash()]);
      await asOwner(c, `insert into public.device_pairings (device_id, gym_id, membership_id, code_hash, expires_at)
        values ($1, $2, $3, $4, now() - interval '3 days')`, [DEV.memberA, GYM_A, M.memberA, nonceHash()]);
      const before = (await asOwner(c, `select (select count(*) from public.audit_events)::int as audit, (select count(*) from public.access_decisions)::int as decisions`)).rows[0];

      const { rows: [r] } = await c.query('select private.purge_operational_state() as r');
      assert.deepEqual(r.r, { rate_limit_counters: 1, device_pairings: 1, access_challenges: 1 });

      const after = (await asOwner(c, `select (select count(*) from public.audit_events)::int as audit, (select count(*) from public.access_decisions)::int as decisions,
        (select count(*) from private.rate_limit_counters where bucket like 'wfive_new:%')::int as fresh,
        (select count(*) from public.access_challenges ch join public.access_decisions d on d.challenge_id = ch.id where d.id = $1)::int as kept`, [granted.decision_id])).rows[0];
      assert.deepEqual(after, { ...before, fresh: 1, kept: 1 });
      // Idempotent.
      assert.deepEqual((await c.query('select private.purge_operational_state() as r')).rows[0].r, { rate_limit_counters: 0, device_pairings: 0, access_challenges: 0 });
    });
  });
});

describe('member personal-data erasure', () => {
  test('clears identifiers, ends access everywhere and keeps pseudonymous ledgers', async () => {
    await as(service, async (c) => {
      const granted = await grantedCheckIn(c);
      const ledgerBefore = (await asOwner(c, 'select count(*)::int as n from public.access_decisions where user_id = $1', [U.memberA])).rows[0].n;
      const { rows: [r] } = await c.query(`select private.erase_member_personal_data($1, 'DPR-2026-001') as r`, [U.memberA]);
      assert.deepEqual(r.r, {
        memberships_ended: 1, entitlements_cancelled: 1, devices_revoked_or_cleared: 1, pairings_deleted: 0,
        reception_events_blanked: 1, profile_cleared: true,
      });
      const state = (await asOwner(c, `
        select p.full_name, p.phone_e164,
               (select array_agg(distinct status::text) from public.gym_memberships where user_id = $1) as memberships,
               (select array_agg(distinct s.status::text) from public.subscriptions s join public.gym_memberships m on m.id = s.membership_id where m.user_id = $1) as subs,
               (select array_agg(distinct d.status::text || ':' || coalesce(d.label, '-')) from public.device_registrations d join public.gym_memberships m on m.id = d.membership_id where m.user_id = $1) as devices,
               (select member_display_name from public.reception_events where decision_id = $2) as feed_name,
               (select count(*)::int from public.access_decisions where user_id = $1) as decisions
          from public.profiles p where p.id = $1`, [U.memberA, granted.decision_id])).rows[0];
      assert.deepEqual(state, {
        full_name: null, phone_e164: null, memberships: ['ended'], subs: ['cancelled'], devices: ['revoked:-'], feed_name: null, decisions: ledgerBefore,
      });
      const audit = (await asOwner(c, `select gym_id, actor_type, target_id, metadata from public.audit_events where action = 'privacy.member_erased'`)).rows;
      assert.deepEqual(audit, [{ gym_id: GYM_A, actor_type: 'service', target_id: U.memberA, metadata: { request_ref: 'DPR-2026-001' } }]);

      // Access stops immediately: the next scan is refused.
      const after = await grantedCheckIn(c);
      assert.deepEqual([after.decision, after.reason], ['denied', 'membership_inactive']);
      // Erasing twice is harmless.
      const again = (await c.query(`select private.erase_member_personal_data($1, 'DPR-2026-001') as r`, [U.memberA])).rows[0].r;
      assert.equal(again.memberships_ended, 0);
    });
  });

  test('erases a member of several gyms in every gym, and leaves other people untouched', async () => {
    await as(service, async (c) => {
      await c.query(`select private.erase_member_personal_data($1, 'DPR-2026-002')`, [U.multi]);
      const ms = (await asOwner(c, 'select gym_id, status::text from public.gym_memberships where user_id = $1 order by gym_id', [U.multi])).rows;
      assert.deepEqual(ms, [{ gym_id: GYM_A, status: 'ended' }, { gym_id: GYM_B, status: 'ended' }]);
      const others = (await asOwner(c, `select count(*)::int as n from public.profiles where full_name is null and id <> $1`, [U.multi])).rows[0].n;
      assert.equal(others, 0);
    });
  });

  test('the request reference must be a ticket id, never a name or phone number', async () => {
    for (const ref of ['Grace Nakato', '+256700000104', 'x', '']) {
      await rejects(service, `select private.erase_member_personal_data($1, $2)`, [U.memberA, ref], '22023');
    }
  });

  test('reception events stay append-only outside erasure, for every role including the owner', async () => {
    await as(service, async (c) => {
      const granted = await grantedCheckIn(c);
      await c.query('savepoint s');
      await assert.rejects(c.query('update public.reception_events set member_display_name = null where decision_id = $1', [granted.decision_id]), PERMISSION_DENIED);
      await c.query('rollback to savepoint s');
      await c.query('reset role');
      await assert.rejects(c.query('update public.reception_events set member_display_name = null where decision_id = $1', [granted.decision_id]), /append-only/);
      await c.query('rollback to savepoint s');
      await c.query('reset role');
      await c.query(`select set_config('gymplus.erasure', 'on', true)`);
      // Even with the erasure flag, only blanking the name is allowed.
      await assert.rejects(c.query(`update public.reception_events set decision = 'denied', member_display_name = null where decision_id = $1`, [granted.decision_id]), /append-only/);
      await c.query('rollback to savepoint s');
      await c.query('reset role');
      await c.query(`select set_config('gymplus.erasure', 'on', true)`);
      await assert.rejects(c.query(`update public.reception_events set member_display_name = 'Someone E.' where decision_id = $1`, [granted.decision_id]), /append-only/);
      await c.query('rollback to savepoint s');
      await c.query('reset role');
      await c.query(`select set_config('gymplus.erasure', 'on', true)`);
      await assert.rejects(c.query('delete from public.reception_events where decision_id = $1', [granted.decision_id]), /append-only/);
    });
  });
});
