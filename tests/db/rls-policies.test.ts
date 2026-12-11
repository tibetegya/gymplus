// AC2: RLS covers USING and WITH CHECK paths and is default-deny.
import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import {
  anon, as, GYM_A, M, PERMISSION_DENIED, rejects, rows, RLS_VIOLATION, service, SUB, TX, U, user,
} from '../helpers/db.ts';

describe('default deny (catalog)', () => {
  test('every table in public has row level security enabled', async () => {
    const tables = await rows<{ relname: string; relrowsecurity: boolean }>(
      service,
      `select c.relname, c.relrowsecurity from pg_class c join pg_namespace n on n.oid = c.relnamespace
        where n.nspname = 'public' and c.relkind in ('r', 'p') order by 1`,
    );
    assert.ok(tables.length >= 7);
    for (const t of tables) assert.ok(t.relrowsecurity, `${t.relname} has RLS disabled`);
  });

  test('anon holds no privilege on any public table', async () => {
    const granted = await rows<{ table_name: string; privilege_type: string }>(
      service,
      `select table_name, privilege_type from information_schema.role_table_grants
        where table_schema = 'public' and grantee in ('anon', 'PUBLIC')`,
    );
    assert.deepEqual(granted, []);
    const colGrants = await rows(
      service,
      `select 1 from information_schema.column_privileges where table_schema = 'public' and grantee in ('anon', 'PUBLIC')`,
    );
    assert.deepEqual(colGrants, []);
  });

  test('every privilege granted to authenticated is matched by an explicit policy for that command', async () => {
    const grants = await rows<{ table_name: string; privilege_type: string }>(
      service,
      `select distinct table_name, privilege_type from information_schema.column_privileges
        where table_schema = 'public' and grantee = 'authenticated'
          and privilege_type in ('SELECT', 'INSERT', 'UPDATE', 'DELETE')`,
    );
    const policies = await rows<{ tablename: string; cmd: string; qual: string | null; with_check: string | null; roles: string[] }>(
      service,
      `select tablename, cmd, qual, with_check, roles::text[] as roles from pg_policies where schemaname = 'public'`,
    );
    for (const g of grants) {
      const match = policies.filter((p) => p.tablename === g.table_name && (p.cmd === g.privilege_type || p.cmd === 'ALL'));
      assert.ok(match.length > 0, `${g.table_name} grants ${g.privilege_type} without a policy`);
    }
    for (const p of policies) {
      assert.deepEqual(p.roles, ['authenticated'], `${p.tablename} policy must target authenticated only`);
      if (p.cmd === 'SELECT' || p.cmd === 'DELETE') assert.ok(p.qual, `${p.tablename} ${p.cmd} lacks USING`);
      if (p.cmd === 'INSERT') assert.ok(p.with_check, `${p.tablename} INSERT lacks WITH CHECK`);
      if (p.cmd === 'UPDATE') {
        assert.ok(p.qual && p.with_check, `${p.tablename} UPDATE needs both USING and WITH CHECK`);
      }
      assert.notEqual(p.cmd, 'ALL', 'use per-command policies');
    }
  });

  test('test database carries Supabase-style permissive default privileges (so grant tests are meaningful)', async () => {
    const acl = await rows<{ acl: string }>(
      service,
      `select d.defaclacl::text as acl from pg_default_acl d join pg_namespace n on n.oid = d.defaclnamespace
        where n.nspname = 'public' and d.defaclobjtype = 'r'`,
    );
    assert.equal(acl.length, 1);
    for (const role of ['anon', 'authenticated', 'service_role']) assert.match(acl[0]!.acl, new RegExp(`${role}=arwdDxt`));
  });

  test('service_role holds only the DML it needs: no TRUNCATE/TRIGGER/REFERENCES, audit is SELECT/INSERT only', async () => {
    const extra = await rows<{ table_name: string; privilege_type: string }>(
      service,
      `select table_name, privilege_type from information_schema.role_table_grants
        where table_schema = 'public' and grantee = 'service_role'
          and privilege_type in ('TRUNCATE', 'TRIGGER', 'REFERENCES')`,
    );
    assert.deepEqual(extra, []);
    const audit = await rows<{ privilege_type: string }>(
      service,
      `select privilege_type from information_schema.role_table_grants
        where table_schema = 'public' and table_name = 'audit_events' and grantee = 'service_role' order by 1`,
    );
    assert.deepEqual(audit.map((r) => r.privilege_type), ['INSERT', 'SELECT']);
  });

  test('public functions are executable only by the intended roles', async () => {
    const fns = await rows<{ fn: string; anon: boolean; authn: boolean; svc: boolean }>(
      service,
      `select p.proname as fn,
              has_function_privilege('anon', p.oid, 'EXECUTE') as anon,
              has_function_privilege('authenticated', p.oid, 'EXECUTE') as authn,
              has_function_privilege('service_role', p.oid, 'EXECUTE') as svc
         from pg_proc p join pg_namespace n on n.oid = p.pronamespace
        where n.nspname = 'public' order by 1`,
    );
    assert.deepEqual(fns, [
      { fn: 'record_audit_event', anon: false, authn: false, svc: true },
      { fn: 'respond_to_gym_invitation', anon: false, authn: true, svc: false },
    ]);
  });

  test('no DELETE is granted to clients on any table', async () => {
    const del = await rows(
      service,
      `select table_name from information_schema.role_table_grants
        where table_schema = 'public' and grantee = 'authenticated' and privilege_type in ('DELETE', 'TRUNCATE')`,
    );
    assert.deepEqual(del, []);
  });

  test('policy lookups are indexed', async () => {
    const idx = await rows<{ indexdef: string }>(service, `select indexdef from pg_indexes where schemaname = 'public'`);
    const defs = idx.map((i) => i.indexdef).join('\n');
    assert.match(defs, /gym_memberships_user_active_idx ON public\.gym_memberships USING btree \(user_id, gym_id\) INCLUDE \(role\) WHERE/);
    assert.match(defs, /ON public\.gym_memberships USING btree \(gym_id, user_id\)/);
    for (const t of ['subscriptions', 'transactions', 'device_registrations']) {
      assert.match(defs, new RegExp(`ON public\\.${t} USING btree \\(gym_id`), `${t} lacks a gym_id-leading index`);
      assert.match(defs, new RegExp(`ON public\\.${t} USING btree \\(membership_id`), `${t} lacks a membership_id index`);
    }
    assert.match(defs, /ON public\.audit_events USING btree \(gym_id, occurred_at DESC\)/);
  });
});

describe('default deny (behaviour)', () => {
  const tables = ['gyms', 'profiles', 'gym_memberships', 'subscriptions', 'transactions', 'device_registrations', 'audit_events'];

  for (const t of tables) {
    test(`anon is denied reading ${t}`, async () => {
      await rejects(anon, `select * from public.${t}`, [], '42501', PERMISSION_DENIED);
    });
  }

  test('authenticated user with no membership sees nothing tenant-scoped', async () => {
    for (const t of tables.filter((x) => x !== 'profiles')) {
      const r = await rows(user(U.outsider), `select * from public.${t}`);
      assert.equal(r.length, 0, `outsider read ${t}`);
    }
    const prof = await rows<{ id: string }>(user(U.outsider), 'select id from public.profiles');
    assert.deepEqual(prof.map((p) => p.id), [U.outsider]);
  });

  test('a JWT without sub (auth.uid() null) sees nothing', async () => {
    await as(user(U.memberA), async (c) => {
      await c.query(`select set_config('request.jwt.claims', '{"role":"authenticated"}', true)`);
      for (const t of tables) {
        const r = await c.query(`select 1 from public.${t}`);
        assert.equal(r.rowCount, 0, t);
      }
    });
  });

  test('server-authoritative tables reject client writes outright', async () => {
    await rejects(user(U.ownerA), `update public.subscriptions set status = 'active' where id = $1`, [SUB.expiredA], '42501', PERMISSION_DENIED);
    await rejects(
      user(U.ownerA),
      `insert into public.subscriptions (gym_id, membership_id, plan_code) values ($1, $2, 'free')`,
      [GYM_A, M.memberA],
      '42501',
      PERMISSION_DENIED,
    );
    await rejects(user(U.ownerA), `update public.transactions set status = 'paid' where id = $1`, [TX.pendingA], '42501', PERMISSION_DENIED);
    await rejects(user(U.ownerA), `delete from public.transactions where id = $1`, [TX.paidA], '42501', PERMISSION_DENIED);
    await rejects(user(U.ownerA), `update public.device_registrations set status = 'trusted'`, [], '42501', PERMISSION_DENIED);
    await rejects(
      user(U.ownerA),
      `insert into public.audit_events (gym_id, actor_type, action, result) values ($1, 'system', 'fake.event', 'success')`,
      [GYM_A],
      '42501',
      PERMISSION_DENIED,
    );
    await rejects(user(U.ownerA), `delete from public.audit_events`, [], '42501', PERMISSION_DENIED);
    await rejects(user(U.ownerA), `update public.gyms set tier = 'enterprise' where id = $1`, [GYM_A], '42501', PERMISSION_DENIED);
    await rejects(user(U.ownerA), `insert into public.gyms (slug, name) values ('rogue', 'Rogue')`, [], '42501', PERMISSION_DENIED);
  });

  test('members cannot see other members of their own gym, nor the audit trail', async () => {
    const ms = await rows<{ user_id: string }>(user(U.memberA), 'select user_id from public.gym_memberships');
    assert.deepEqual(ms.map((m) => m.user_id), [U.memberA]);
    const tx = await rows<{ id: string }>(user(U.memberA), 'select id from public.transactions');
    assert.deepEqual(tx.map((t) => t.id), [TX.paidA]);
    assert.equal((await rows(user(U.memberA), 'select 1 from public.audit_events')).length, 0);
    assert.equal((await rows(user(U.staffA), 'select 1 from public.audit_events')).length, 0);
  });

  test('client role helpers are not callable by anon', async () => {
    await rejects(anon, `select private.active_gym_ids()`, [], '42501', PERMISSION_DENIED);
    await rejects(user(U.memberA), `select private.has_active_entitlement($1)`, [M.memberA], '42501', PERMISSION_DENIED);
  });
});

describe('USING paths', () => {
  test('owner/admin UPDATE on gyms is limited to rows USING admits', async () => {
    await as(user(U.adminA), async (c) => {
      const r = await c.query(`update public.gyms set theme_config = '{"primary_color":"#000000"}' returning id`);
      assert.deepEqual(r.rows.map((x) => x.id), [GYM_A]);
    });
    await as(user(U.memberA), async (c) => {
      const r = await c.query(`update public.gyms set name = 'member rename'`);
      assert.equal(r.rowCount, 0, 'member is not admitted by the USING clause');
    });
  });

  test('admin UPDATE cannot target their own membership or an owner row', async () => {
    await as(user(U.adminA), async (c) => {
      assert.equal((await c.query(`update public.gym_memberships set role = 'owner' where id = $1`, [M.adminA])).rowCount, 0);
      assert.equal((await c.query(`update public.gym_memberships set status = 'suspended' where id = $1`, [M.ownerA])).rowCount, 0);
    });
  });

  test('profiles UPDATE only reaches own row', async () => {
    await as(user(U.staffA), async (c) => {
      assert.equal((await c.query(`update public.profiles set full_name = 'x' where id = $1`, [U.memberA])).rowCount, 0);
      assert.equal((await c.query(`update public.profiles set full_name = 'Staff A' where id = $1`, [U.staffA])).rowCount, 1);
    });
  });
});

describe('WITH CHECK paths', () => {
  test('no client role can create a membership row (creation is server-only)', async () => {
    for (const actor of [U.ownerA, U.adminA, U.outsider]) {
      await rejects(
        user(actor),
        `insert into public.gym_memberships (gym_id, user_id, role, status) values ($1, $2, 'member', 'invited')`,
        [GYM_A, U.outsider],
        '42501',
        PERMISSION_DENIED,
      );
    }
  });

  test('owner may grant admin; admin may grant trainer (positive WITH CHECK)', async () => {
    await as(user(U.ownerA), async (c) => {
      const r = await c.query(`update public.gym_memberships set role = 'admin' where id = $1 returning role`, [M.staffA]);
      assert.equal(r.rows[0]?.role, 'admin');
    });
    await as(user(U.adminA), async (c) => {
      const r = await c.query(`update public.gym_memberships set role = 'trainer' where id = $1 returning role`, [M.staffA]);
      assert.equal(r.rows[0]?.role, 'trainer');
    });
  });

  test('admin UPDATE that would escalate a row to owner fails WITH CHECK', async () => {
    await rejects(user(U.adminA), `update public.gym_memberships set role = 'owner' where id = $1`, [M.memberA], '42501', RLS_VIOLATION);
    await rejects(user(U.adminA), `update public.gym_memberships set role = 'admin' where id = $1`, [M.staffA], '42501', RLS_VIOLATION);
  });

  test('staff cash entry must be pending, cash, self-attributed and provider-free', async () => {
    const base = `insert into public.transactions (gym_id, membership_id, amount_ugx, payment_method, status, recorded_by, provider, provider_ref)
                  values ($1, $2, 50000, $3, $4, $5, $6, $7) returning id, status`;
    await as(user(U.staffA), async (c) => {
      const ok = await c.query(base, [GYM_A, M.memberA, 'cash', 'pending', U.staffA, null, null]);
      assert.equal(ok.rows[0]?.status, 'pending');
    });
    const bad: unknown[][] = [
      [GYM_A, M.memberA, 'cash', 'paid', U.staffA, null, null],
      [GYM_A, M.memberA, 'mtn_momo', 'pending', U.staffA, null, null],
      [GYM_A, M.memberA, 'cash', 'pending', U.ownerA, null, null],
      [GYM_A, M.memberA, 'cash', 'pending', U.staffA, 'pesapal', 'FAKE-REF'],
    ];
    for (const params of bad) await rejects(user(U.staffA), base, params, '42501', RLS_VIOLATION);
    await rejects(user(U.memberA), base, [GYM_A, M.memberA, 'cash', 'pending', U.memberA, null, null], '42501', RLS_VIOLATION);
  });

  test('member device registration must be pending and on an own active membership', async () => {
    const sql = `insert into public.device_registrations (gym_id, membership_id, device_key_hash, status) values ($1, $2, $3, $4) returning status`;
    await as(user(U.memberA), async (c) => {
      const r = await c.query(sql, [GYM_A, M.memberA, 'newMemberDeviceHash00001', 'pending']);
      assert.equal(r.rows[0]?.status, 'pending');
    });
    await rejects(user(U.memberA), sql, [GYM_A, M.memberA, 'selfTrustedDeviceHash001', 'trusted'], '42501', RLS_VIOLATION);
    await rejects(user(U.memberA), sql, [GYM_A, M.staffA, 'otherMembersDevice000001', 'pending'], '42501', RLS_VIOLATION);
  });

  test('profiles INSERT/UPDATE WITH CHECK pins id to auth.uid()', async () => {
    await rejects(
      user(U.outsider),
      `insert into public.profiles (id, full_name) values ($1, 'impostor')`,
      [U.memberA],
      '42501',
      RLS_VIOLATION,
    );
  });
});
