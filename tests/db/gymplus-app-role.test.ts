// db/ops/gymplus_app_role.sql (ADR 0006 §9 step 3, NEON_CUTOVER_PREP §7.2):
// the runtime login role can only SET ROLE into the request roles, inherits no
// privileges, and the script refuses to leave an over-privileged role behind.
// CREATE ROLE is transactional: every test rolls back, so the cluster is untouched.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { describe, test } from 'node:test';
import { pool } from '../helpers/db.ts';

const sql = readFileSync(new URL('../../db/ops/gymplus_app_role.sql', import.meta.url), 'utf8');

async function inRolledBack<T>(fn: (c: import('pg').PoolClient) => Promise<T>): Promise<T> {
  const c = await pool.connect();
  try {
    await c.query('begin');
    return await fn(c);
  } finally {
    await c.query('rollback').catch(() => undefined);
    c.release();
  }
}

describe('gymplus_app runtime role', () => {
  test('is a plain login role with SET-only membership of the three request roles and no direct table access', async () => {
    await inRolledBack(async (c) => {
      await c.query(sql);
      const { rows: [role] } = await c.query(`select rolcanlogin, rolsuper, rolcreaterole, rolcreatedb, rolbypassrls from pg_roles where rolname = 'gymplus_app'`);
      assert.deepEqual(role, { rolcanlogin: true, rolsuper: false, rolcreaterole: false, rolcreatedb: false, rolbypassrls: false });
      const { rows: grants } = await c.query(`select r.rolname, m.inherit_option, m.set_option, m.admin_option from pg_auth_members m
        join pg_roles r on r.oid = m.roleid where m.member = 'gymplus_app'::regrole order by 1`);
      assert.deepEqual(grants, ['anon', 'authenticated', 'service_role'].map((rolname) => ({ rolname, inherit_option: false, set_option: true, admin_option: false })));
      const { rows: [direct] } = await c.query(`select has_table_privilege('gymplus_app', 'public.gyms', 'select') as gyms,
        has_table_privilege('gymplus_app', 'public.gym_memberships', 'select') as memberships`);
      assert.deepEqual(direct, { gyms: false, memberships: false });
      await c.query('set local role gymplus_app');
      await c.query('set local role authenticated');
      const { rows: [who] } = await c.query('select current_user');
      assert.equal(who.current_user, 'authenticated');
    });
  });

  test('refuses to run twice instead of silently re-granting an existing role', async () => {
    await inRolledBack(async (c) => {
      await c.query(sql);
      await assert.rejects(c.query(sql), /role "gymplus_app" already exists/);
    });
  });

  test('its self-check rejects an over-privileged role', async () => {
    const selfCheck = sql.slice(sql.lastIndexOf('do $$'));
    await inRolledBack(async (c) => {
      await c.query(sql);
      await c.query('alter role gymplus_app bypassrls');
      await assert.rejects(c.query(selfCheck), /gymplus_app is not least-privilege: role has an elevated attribute/);
    });
    await inRolledBack(async (c) => {
      await c.query(sql);
      await c.query('grant anon to gymplus_app with inherit true');
      await assert.rejects(c.query(selfCheck), /unexpected membership anon/);
    });
    await inRolledBack(async (c) => {
      await c.query(sql);
      await c.query('revoke service_role from gymplus_app');
      await assert.rejects(c.query(selfCheck), /missing SET grant on service_role/);
    });
    await inRolledBack(async (c) => {
      await c.query(sql);
      await c.query('alter role authenticated bypassrls');
      await assert.rejects(c.query(selfCheck), /request role authenticated has BYPASSRLS/);
    });
  });

  test('its precheck refuses a runner without ADMIN on the request roles and creates nothing', async () => {
    await inRolledBack(async (c) => {
      await c.query('create role cutover_fixture_runner createrole');
      await c.query('set local role cutover_fixture_runner');
      await assert.rejects(c.query(sql), /run as a role with ADMIN on anon/);
    });
  });
});
