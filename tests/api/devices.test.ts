// AC4: device registration, replacement and recovery are explicit and audited,
// and an untrusted device gets a clear denied state.
import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import { DEVICE_DENIAL_COPY, type DeviceTrustState } from '../../src/domain/onboarding.ts';
import { GYM_A, GYM_B, U } from '../helpers/db.ts';
import { auditFor, createUser, freshDatabase, harness, newDeviceSecret, SLUG_A, SLUG_B } from '../helpers/onboarding.ts';

const pool = await freshDatabase();
const { call, rotate } = harness(pool);

async function newMember(slug: string, owner: string): Promise<string> {
  const user = await createUser(pool, 'device');
  const token = await rotate(owner, slug);
  const res = await call('POST', '/api/join', { as: user, body: { via: 'qr', token } });
  assert.equal(res.status, 201);
  return user;
}

const verify = async (user: string, device?: string) => call('POST', '/api/me/devices/verify', { as: user, device });
const stateOf = (body: unknown) => (body as { device: DeviceTrustState }).device;

describe('registration and the denied states', () => {
  test('first device is trusted; others are pending; each mismatch has an explicit reason', async () => {
    const user = await newMember(SLUG_A, U.ownerA);
    const phone1 = newDeviceSecret();
    const phone2 = newDeviceSecret();

    const none = await verify(user);
    assert.deepEqual([none.status, none.body], [403, { error: 'device_not_trusted', device: { state: 'denied', reason: 'no_device_presented' } }]);
    assert.equal(stateOf((await verify(user, phone1)).body).state, 'denied');
    assert.deepEqual(stateOf((await verify(user, phone1)).body), { state: 'denied', reason: 'device_not_registered' });

    const first = await call('POST', '/api/me/devices', { as: user, body: { device_secret: phone1, label: 'Tecno Spark' } });
    assert.equal(first.status, 201);
    assert.deepEqual(first.body, { outcome: 'trusted_first_device', device: { state: 'trusted' } });
    assert.deepEqual((await verify(user, phone1)).body, { device: { state: 'trusted' } });

    const again = await call('POST', '/api/me/devices', { as: user, body: { device_secret: phone1 } });
    assert.equal((again.body as { outcome: string }).outcome, 'already_trusted');

    const second = await call('POST', '/api/me/devices', { as: user, body: { device_secret: phone2 } });
    assert.deepEqual(second.body, { outcome: 'pending_approval', device: { state: 'denied', reason: 'device_pending_approval' } });
    const unknown = await verify(user, newDeviceSecret());
    assert.deepEqual(stateOf(unknown.body), { state: 'denied', reason: 'device_mismatch' });

    // Home carries the same explicit state, and the copy names a next step.
    const home = await call('GET', '/api/me/gym', { as: user, device: phone2 });
    assert.deepEqual((home.body as { device: unknown }).device, { state: 'denied', reason: 'device_pending_approval' });
    for (const copy of Object.values(DEVICE_DENIAL_COPY)) assert.match(copy, /register|approve|reception/i);

    const denials = (await auditFor(pool, user)).filter((e) => e.action === 'device.verify_denied').map((e) => e.reason);
    assert.deepEqual(denials, ['no_device_presented', 'device_not_registered', 'device_not_registered', 'device_mismatch']);
    const registered = (await auditFor(pool, user)).filter((e) => e.action === 'device.registered').map((e) => e.metadata.outcome);
    assert.deepEqual(registered, ['trusted_first_device', 'already_trusted', 'pending_approval']);
  });

  test('device secrets are never stored or audited in clear', async () => {
    const user = await newMember(SLUG_A, U.ownerA);
    const secret = newDeviceSecret();
    await call('POST', '/api/me/devices', { as: user, body: { device_secret: secret, label: 'x' } });
    await verify(user, newDeviceSecret());
    const leaks = await pool.query(
      `select 1 from public.device_registrations d where d::text like $1
       union all select 1 from public.audit_events a where a::text like $1`,
      [`%${secret.slice(0, 20)}%`],
    );
    assert.equal(leaks.rowCount, 0);
  });

  test('device registration body cannot carry tenant or status fields', async () => {
    const user = await newMember(SLUG_A, U.ownerA);
    for (const extra of [{ gym_id: GYM_B }, { membership_id: GYM_A }, { status: 'trusted' }]) {
      const res = await call('POST', '/api/me/devices', { as: user, body: { device_secret: newDeviceSecret(), ...extra } });
      assert.equal(res.status, 400);
      assert.equal((res.body as { error: string }).error, 'unexpected_field');
    }
  });
});

describe('self-service replacement and switch limit', () => {
  test('only the trusted device can approve the new one; the old one is then revoked', async () => {
    const user = await newMember(SLUG_A, U.ownerA);
    const oldPhone = newDeviceSecret();
    const newPhone = newDeviceSecret();
    await call('POST', '/api/me/devices', { as: user, body: { device_secret: oldPhone } });
    await call('POST', '/api/me/devices', { as: user, body: { device_secret: newPhone } });

    // The pending device cannot approve itself.
    const self = await call('POST', '/api/me/devices/approve-replacement', { as: user, device: newPhone });
    assert.equal(self.status, 403);
    assert.deepEqual(self.body, { error: 'device_not_trusted', device: { state: 'denied', reason: 'device_pending_approval' } });

    const ok = await call('POST', '/api/me/devices/approve-replacement', { as: user, device: oldPhone });
    assert.deepEqual([ok.status, ok.body], [200, { outcome: 'replaced' }]);
    assert.deepEqual((await verify(user, newPhone)).body, { device: { state: 'trusted' } });
    assert.deepEqual(stateOf((await verify(user, oldPhone)).body), { state: 'denied', reason: 'device_revoked' });
    // A revoked device cannot be re-registered.
    const back = await call('POST', '/api/me/devices', { as: user, body: { device_secret: oldPhone } });
    assert.deepEqual([back.status, back.body], [403, { error: 'device_revoked' }]);

    const ledger = await pool.query(`select method, over_limit from public.device_switches s
      join public.gym_memberships m on m.id = s.membership_id where m.user_id = $1`, [user]);
    assert.deepEqual(ledger.rows, [{ method: 'self_service', over_limit: false }]);
    const actions = (await auditFor(pool, user)).map((e) => `${e.action}:${e.result}`);
    assert.ok(actions.includes('device.replace_denied:denied'));
    assert.ok(actions.includes('device.replaced:success'));
    const trig = await pool.query(`select count(*)::int as n from public.audit_events where action = 'device_switch.created' and gym_id = $1`, [GYM_A]);
    assert.ok(trig.rows[0].n >= 1, 'ledger insert is audited by trigger');
  });

  test('switch limit: gym B allows one switch per window; the next is refused', async () => {
    const user = await newMember(SLUG_B, U.ownerB);
    const a = newDeviceSecret();
    const b = newDeviceSecret();
    const c = newDeviceSecret();
    await call('POST', '/api/me/devices', { as: user, gym: SLUG_B, body: { device_secret: a } });
    await call('POST', '/api/me/devices', { as: user, gym: SLUG_B, body: { device_secret: b } });
    assert.equal((await call('POST', '/api/me/devices/approve-replacement', { as: user, device: a })).status, 200);
    await call('POST', '/api/me/devices', { as: user, body: { device_secret: c } });
    const limited = await call('POST', '/api/me/devices/approve-replacement', { as: user, device: b });
    assert.deepEqual([limited.status, limited.body], [429, { error: 'device_switch_limit_reached', limit: 1 }]);
    assert.deepEqual((await verify(user, b)).body, { device: { state: 'trusted' } }, 'refused switch leaves trust unchanged');
    const reasons = (await auditFor(pool, user)).filter((e) => e.action === 'device.replace_denied').map((e) => e.reason);
    assert.deepEqual(reasons, ['device_switch_limit_reached']);

    // Switches older than the window no longer count.
    await pool.query(`alter table public.device_switches disable trigger device_switches_append_only`);
    await pool.query(`update public.device_switches s set created_at = now() - interval '31 days'
                        from public.gym_memberships m where m.id = s.membership_id and m.user_id = $1`, [user]);
    await pool.query(`alter table public.device_switches enable trigger device_switches_append_only`);
    assert.equal((await call('POST', '/api/me/devices/approve-replacement', { as: user, device: b })).status, 200);
  });
});

describe('staff-assisted recovery (lost phone)', () => {
  test('staff approve a pending device after an in-person check; audited with the actor', async () => {
    const user = await newMember(SLUG_A, U.ownerA);
    const lost = newDeviceSecret();
    const replacement = newDeviceSecret();
    await call('POST', '/api/me/devices', { as: user, body: { device_secret: lost } });
    await call('POST', '/api/me/devices', { as: user, body: { device_secret: replacement, label: 'New phone' } });

    const pending = await call('GET', '/api/staff/devices/pending', { as: U.staffA, gym: SLUG_A });
    assert.equal(pending.status, 200);
    const mine = (pending.body as { devices: { deviceRef: string; label: string }[] }).devices.find((d) => d.label === 'New phone');
    assert.ok(mine);

    // The in-person confirmation is mandatory.
    const unconfirmed = await call('POST', '/api/staff/devices/recover', { as: U.staffA, gym: SLUG_A, body: { device_ref: mine.deviceRef } });
    assert.equal(unconfirmed.status, 400);
    // Members cannot use the staff path.
    const byMember = await call('POST', '/api/staff/devices/recover', { as: U.memberA, gym: SLUG_A, body: { device_ref: mine.deviceRef, identity_verified_in_person: true } });
    assert.deepEqual([byMember.status, byMember.body], [403, { error: 'forbidden_role' }]);

    const ok = await call('POST', '/api/staff/devices/recover', { as: U.staffA, gym: SLUG_A, body: { device_ref: mine.deviceRef, identity_verified_in_person: true } });
    assert.deepEqual([ok.status, ok.body], [200, { outcome: 'recovered' }]);
    assert.deepEqual((await verify(user, replacement)).body, { device: { state: 'trusted' } });
    assert.deepEqual(stateOf((await verify(user, lost)).body), { state: 'denied', reason: 'device_revoked' });

    const staffAudit = (await auditFor(pool, U.staffA)).find((e) => e.action === 'device.recovered');
    assert.equal(staffAudit?.gym_id, GYM_A);
    assert.deepEqual(staffAudit?.metadata, { method: 'staff_recovery', verification: 'in_person', over_limit: false });
    const ledger = await pool.query(`select s.method, s.approved_by from public.device_switches s
      join public.gym_memberships m on m.id = s.membership_id where m.user_id = $1`, [user]);
    assert.deepEqual(ledger.rows, [{ method: 'staff_recovery', approved_by: U.staffA }]);
  });

  test('over the switch limit: staff are refused, an admin may override with a recorded reason', async () => {
    const user = await newMember(SLUG_A, U.ownerA);
    const secrets = [newDeviceSecret(), newDeviceSecret(), newDeviceSecret(), newDeviceSecret()];
    await call('POST', '/api/me/devices', { as: user, body: { device_secret: secrets[0] } });
    for (let i = 1; i <= 2; i++) {
      await call('POST', '/api/me/devices', { as: user, body: { device_secret: secrets[i] } });
      assert.equal((await call('POST', '/api/me/devices/approve-replacement', { as: user, device: secrets[i - 1] })).status, 200);
    }
    await call('POST', '/api/me/devices', { as: user, body: { device_secret: secrets[3] } });
    const ref = (await pool.query<{ id: string }>(`select d.id from public.device_registrations d join public.gym_memberships m on m.id = d.membership_id
      where m.user_id = $1 and d.status = 'pending'`, [user])).rows[0]!.id;

    const staff = await call('POST', '/api/staff/devices/recover', { as: U.staffA, gym: SLUG_A, body: { device_ref: ref, identity_verified_in_person: true, override_reason: 'phone stolen' } });
    assert.deepEqual([staff.status, staff.body], [429, { error: 'device_switch_limit_reached', limit: 2 }]);
    const adminNoReason = await call('POST', '/api/staff/devices/recover', { as: U.adminA, gym: SLUG_A, body: { device_ref: ref, identity_verified_in_person: true } });
    assert.equal(adminNoReason.status, 429);
    const admin = await call('POST', '/api/staff/devices/recover', { as: U.adminA, gym: SLUG_A, body: { device_ref: ref, identity_verified_in_person: true, override_reason: 'phone stolen, police report seen' } });
    assert.equal(admin.status, 200);
    const last = await pool.query(`select over_limit, override_reason from public.device_switches where to_device_id = $1`, [ref]);
    assert.deepEqual(last.rows, [{ over_limit: true, override_reason: 'phone stolen, police report seen' }]);
    assert.ok((await auditFor(pool, U.staffA)).some((e) => e.action === 'device.recovery_denied' && e.reason === 'device_switch_limit_reached'));
  });

  test('staff cannot recover their own device, nor a device of another gym', async () => {
    const ownSecret = newDeviceSecret();
    await call('POST', '/api/me/devices', { as: U.staffA, body: { device_secret: ownSecret } });
    await call('POST', '/api/me/devices', { as: U.staffA, body: { device_secret: newDeviceSecret() } });
    const own = (await pool.query<{ id: string }>(`select id from public.device_registrations d where d.membership_id = 'a1000000-0000-4000-8000-000000000003' and status = 'pending'`)).rows[0]!.id;
    const res = await call('POST', '/api/staff/devices/recover', { as: U.staffA, gym: SLUG_A, body: { device_ref: own, identity_verified_in_person: true } });
    assert.deepEqual([res.status, res.body], [403, { error: 'cannot_recover_own_device' }]);

    // Fixture DEV.memberB is a pending device in gym B.
    const cross = await call('POST', '/api/staff/devices/recover', { as: U.adminA, gym: SLUG_A, body: { device_ref: 'b4000000-0000-4000-8000-000000000004', identity_verified_in_person: true } });
    assert.deepEqual([cross.status, cross.body], [404, { error: 'device_not_found' }]);
    const status = await pool.query(`select status from public.device_registrations where id = 'b4000000-0000-4000-8000-000000000004'`);
    assert.equal(status.rows[0].status, 'pending');
    // ...and gym A's pending list never contains gym B devices.
    const list = await call('GET', '/api/staff/devices/pending', { as: U.adminA, gym: SLUG_A });
    assert.ok(!JSON.stringify(list.body).includes('b4000000-0000-4000-8000-000000000004'));
  });
});
