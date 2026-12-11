// AC4: device registration, replacement and recovery are explicit and audited,
// bound to one specific device by its pairing code, and an untrusted device
// gets a clear denied state.
import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import { DEVICE_DENIAL_COPY, type DeviceTrustState } from '../../src/domain/onboarding.ts';
import { hashDeviceSecret } from '../../src/server/onboarding/devices.ts';
import { withCaller } from '../../src/server/db-context.ts';
import { GYM_A, GYM_B, M, U } from '../helpers/db.ts';
import { auditFor, createUser, freshDatabase, harness, newDeviceSecret, SLUG_A, SLUG_B } from '../helpers/onboarding.ts';

const pool = await freshDatabase();
const { call, rotate } = harness(pool, { staff_recovery_user: { limit: 50, windowSeconds: 3600 } });

async function newMember(slug: string, owner: string): Promise<string> {
  const user = await createUser(pool, 'device');
  const token = await rotate(owner, slug);
  const res = await call('POST', '/api/join', { as: user, body: { via: 'qr', token } });
  assert.equal(res.status, 201);
  return user;
}

type Registration = { outcome: string; device: DeviceTrustState; pairing?: { code: string; expiresAt: string } };
async function register(user: string, secret: string, extra: Record<string, unknown> = {}, gym?: string): Promise<Registration> {
  const res = await call('POST', '/api/me/devices', { as: user, gym, body: { device_secret: secret, ...extra } });
  assert.ok(res.status === 200 || res.status === 201, JSON.stringify(res.body));
  return res.body as Registration;
}
const verify = async (user: string, device?: string) => call('POST', '/api/me/devices/verify', { as: user, device });
const stateOf = (body: unknown) => (body as { device: DeviceTrustState }).device;
const approve = (user: string, trustedSecret: string | undefined, code: unknown) =>
  call('POST', '/api/me/devices/approve-replacement', { as: user, device: trustedSecret, body: { pairing_code: code } });
const deviceId = async (secret: string) =>
  (await pool.query<{ id: string }>('select id from public.device_registrations where device_key_hash = $1', [hashDeviceSecret(secret)])).rows[0]!.id;
const recover = (actor: string, body: Record<string, unknown>, gym = SLUG_A) =>
  call('POST', '/api/staff/devices/recover', { as: actor, gym, body: { identity_verified_in_person: true, ...body } });

describe('registration and the denied states', () => {
  test('first device is trusted; later ones are pending with a pairing code; each mismatch has an explicit reason', async () => {
    const user = await newMember(SLUG_A, U.ownerA);
    const phone1 = newDeviceSecret();
    const phone2 = newDeviceSecret();

    const none = await verify(user);
    assert.deepEqual([none.status, none.body], [403, { error: 'device_not_trusted', device: { state: 'denied', reason: 'no_device_presented' } }]);
    assert.deepEqual(stateOf((await verify(user, phone1)).body), { state: 'denied', reason: 'device_not_registered' });

    assert.deepEqual(await register(user, phone1, { label: 'Tecno Spark' }), { outcome: 'trusted_first_device', device: { state: 'trusted' } });
    assert.deepEqual((await verify(user, phone1)).body, { device: { state: 'trusted' } });
    assert.equal((await register(user, phone1)).outcome, 'already_trusted');

    const second = await register(user, phone2);
    assert.equal(second.outcome, 'pending_approval');
    assert.deepEqual(second.device, { state: 'denied', reason: 'device_pending_approval' });
    assert.match(second.pairing!.code, /^[A-Z2-9]{4}-[A-Z2-9]{4}$/);
    assert.ok(Date.parse(second.pairing!.expiresAt) > Date.now());
    assert.deepEqual(stateOf((await verify(user, newDeviceSecret())).body), { state: 'denied', reason: 'device_mismatch' });

    const home = await call('GET', '/api/me/gym', { as: user, device: phone2 });
    assert.deepEqual((home.body as { device: unknown }).device, { state: 'denied', reason: 'device_pending_approval' });
    for (const copy of Object.values(DEVICE_DENIAL_COPY)) assert.match(copy, /register|approve|reception|code/i);

    const mine = await call('GET', '/api/me/devices', { as: user, device: phone2 });
    const list = (mine.body as { devices: { label: string | null; status: string; thisDevice: boolean }[] }).devices;
    assert.deepEqual(list.map((d) => [d.label, d.status, d.thisDevice]), [['Tecno Spark', 'trusted', false], [null, 'pending', true]]);
    assert.doesNotMatch(JSON.stringify(mine.body), /[0-9a-f]{8}-[0-9a-f]{4}-/);

    const events = await auditFor(pool, user);
    assert.deepEqual(events.filter((e) => e.action === 'device.verify_denied').map((e) => e.reason), ['no_device_presented', 'device_not_registered', 'device_mismatch']);
    assert.deepEqual(events.filter((e) => e.action === 'device.registered').map((e) => e.metadata.outcome), ['trusted_first_device', 'already_trusted', 'pending_approval']);
  });

  test('device secrets and pairing codes are never stored or audited in clear', async () => {
    const user = await newMember(SLUG_A, U.ownerA);
    const secret = newDeviceSecret();
    await register(user, newDeviceSecret());
    const reg = await register(user, secret, { label: 'x' });
    await approve(user, newDeviceSecret(), 'ZZZZ-ZZZZ');
    const code = reg.pairing!.code.replace('-', '');
    const leaks = await pool.query(
      `select 1 from public.device_registrations d where d::text like $1 or d::text like $2
       union all select 1 from public.device_pairings p where p::text like $1 or p::text like $2
       union all select 1 from public.audit_events a where a::text like $1 or a::text like $2`,
      [`%${secret.slice(0, 20)}%`, `%${code}%`],
    );
    assert.equal(leaks.rowCount, 0);
  });

  test('device registration body cannot carry tenant or status fields', async () => {
    const user = await newMember(SLUG_A, U.ownerA);
    for (const extra of [{ gym_id: GYM_B }, { membership_id: GYM_A }, { status: 'trusted' }]) {
      const res = await call('POST', '/api/me/devices', { as: user, body: { device_secret: newDeviceSecret(), ...extra } });
      assert.deepEqual([res.status, (res.body as { error: string }).error], [400, 'unexpected_field']);
    }
  });
});

describe('self-service replacement is bound to one device', () => {
  test('approval needs the trusted device AND the new device’s own code; the old one is then revoked', async () => {
    const user = await newMember(SLUG_A, U.ownerA);
    const oldPhone = newDeviceSecret();
    const newPhone = newDeviceSecret();
    await register(user, oldPhone);
    const reg = await register(user, newPhone, { label: 'New phone' });

    // No code -> rejected outright (the old implicit "latest pending" approval is gone).
    assert.equal((await call('POST', '/api/me/devices/approve-replacement', { as: user, device: oldPhone })).status, 400);
    // The pending device cannot approve itself, even with its own code.
    const self = await approve(user, newPhone, reg.pairing!.code);
    assert.deepEqual([self.status, self.body], [403, { error: 'device_not_trusted', device: { state: 'denied', reason: 'device_pending_approval' } }]);

    const ok = await approve(user, oldPhone, reg.pairing!.code.toLowerCase());
    assert.deepEqual([ok.status, ok.body], [200, { outcome: 'replaced', approved_label: 'New phone' }]);
    assert.deepEqual((await verify(user, newPhone)).body, { device: { state: 'trusted' } });
    assert.deepEqual(stateOf((await verify(user, oldPhone)).body), { state: 'denied', reason: 'device_revoked' });
    const back = await call('POST', '/api/me/devices', { as: user, body: { device_secret: oldPhone } });
    assert.deepEqual([back.status, back.body], [403, { error: 'device_revoked' }]);

    const ledger = await pool.query(`select s.method, s.over_limit from public.device_switches s
      join public.gym_memberships m on m.id = s.membership_id where m.user_id = $1`, [user]);
    assert.deepEqual(ledger.rows, [{ method: 'self_service', over_limit: false }]);
    const actions = (await auditFor(pool, user)).map((e) => `${e.action}:${e.result}`);
    assert.ok(actions.includes('device.replace_denied:denied'));
    assert.ok(actions.includes('device.replaced:success'));
    const trig = await pool.query(`select count(*)::int as n from public.audit_events where action = 'device_switch.created' and gym_id = $1`, [GYM_A]);
    assert.ok(trig.rows[0].n >= 1, 'ledger insert is audited by trigger');
  });

  test('REGRESSION: a session-only attacker registering right before approval cannot get its device trusted', async () => {
    const user = await newMember(SLUG_A, U.ownerA);
    const trustedPhone = newDeviceSecret();
    const memberNewPhone = newDeviceSecret();
    const attackerDevice = newDeviceSecret();
    await register(user, trustedPhone);
    const memberReg = await register(user, memberNewPhone, { label: 'Member new phone' });
    // Attacker holds only the member's access token: registers immediately before the member approves.
    const attackerReg = await register(user, attackerDevice, { label: 'Member new phone' });
    assert.equal(attackerReg.outcome, 'pending_approval');
    assert.notEqual(attackerReg.pairing!.code, memberReg.pairing!.code);
    // The member's pending device was NOT superseded by the later registration.
    assert.deepEqual(stateOf((await verify(user, memberNewPhone)).body), { state: 'denied', reason: 'device_pending_approval' });

    // The attacker cannot approve on its own: no trusted device secret.
    assert.equal((await approve(user, attackerDevice, attackerReg.pairing!.code)).status, 403);
    assert.equal((await approve(user, undefined, attackerReg.pairing!.code)).status, 403);

    // The member approves with the code shown on THEIR new phone.
    const ok = await approve(user, trustedPhone, memberReg.pairing!.code);
    assert.equal(ok.status, 200);
    assert.deepEqual((await verify(user, memberNewPhone)).body, { device: { state: 'trusted' } });
    assert.deepEqual(stateOf((await verify(user, attackerDevice)).body), { state: 'denied', reason: 'device_revoked' });
    const statuses = await pool.query<{ device_key_hash: string; status: string }>(
      `select d.device_key_hash, d.status from public.device_registrations d join public.gym_memberships m on m.id = d.membership_id where m.user_id = $1`,
      [user],
    );
    const byHash = Object.fromEntries(statuses.rows.map((r) => [r.device_key_hash, r.status]));
    assert.equal(byHash[hashDeviceSecret(attackerDevice)], 'revoked');
    assert.equal(byHash[hashDeviceSecret(memberNewPhone)], 'trusted');
    assert.equal(statuses.rows.filter((r) => r.status === 'trusted').length, 1);
    // The ledger names exactly the consented device.
    const ledger = await pool.query(`select to_device_id from public.device_switches where membership_id in (select id from public.gym_memberships where user_id = $1)`, [user]);
    assert.deepEqual(ledger.rows, [{ to_device_id: await deviceId(memberNewPhone) }]);
  });

  test('wrong codes are refused, counted and burn the code after 5 tries; a fresh code is issued only to the device itself', async () => {
    const user = await newMember(SLUG_A, U.ownerA);
    const trusted = newDeviceSecret();
    const pending = newDeviceSecret();
    await register(user, trusted);
    const reg = await register(user, pending);
    for (let i = 0; i < 5; i++) {
      const res = await approve(user, trusted, 'ZZZZ-ZZZ' + 'Y');
      assert.deepEqual([res.status, res.body], [403, { error: 'invalid_pairing_code' }]);
    }
    const burnt = await approve(user, trusted, reg.pairing!.code);
    assert.deepEqual([burnt.status, burnt.body], [403, { error: 'invalid_pairing_code' }], 'code is burnt after 5 failures');
    // Only the holder of the pending device's secret can get a new code.
    const refreshed = await register(user, pending);
    assert.equal(refreshed.outcome, 'already_pending');
    assert.equal((await approve(user, trusted, refreshed.pairing!.code)).status, 200);
    const reasons = (await auditFor(pool, user)).filter((e) => e.action === 'device.replace_denied').map((e) => e.reason);
    assert.equal(reasons.filter((r) => r === 'invalid_pairing_code').length, 6);
  });

  test('expired codes are refused', async () => {
    const user = await newMember(SLUG_A, U.ownerA);
    const trusted = newDeviceSecret();
    const pending = newDeviceSecret();
    await register(user, trusted);
    const reg = await register(user, pending);
    await pool.query(`update public.device_pairings set expires_at = now() - interval '1 second' where device_id = $1`, [await deviceId(pending)]);
    assert.equal((await approve(user, trusted, reg.pairing!.code)).status, 403);
  });

  test('pending devices are capped per membership (3 live codes)', async () => {
    const user = await newMember(SLUG_A, U.ownerA);
    await register(user, newDeviceSecret());
    for (let i = 0; i < 3; i++) assert.equal((await register(user, newDeviceSecret())).outcome, 'pending_approval');
    const res = await call('POST', '/api/me/devices', { as: user, body: { device_secret: newDeviceSecret() } });
    assert.deepEqual([res.status, res.body], [429, { error: 'too_many_pending_devices' }]);
  });

  test('W1 direct PostgREST pending inserts are inert: no code, never approvable, not counted', async () => {
    const user = await newMember(SLUG_A, U.ownerA);
    const trusted = newDeviceSecret();
    await register(user, trusted);
    const membership = (await pool.query<{ id: string }>('select id from public.gym_memberships where user_id = $1', [user])).rows[0]!.id;
    const client = await pool.connect();
    let directId: string;
    try {
      // Exactly what a client can do with the anon key + member JWT through PostgREST (W1 policy).
      directId = await withCaller(client, { kind: 'user', userId: user }, async (c) =>
        (await c.query<{ id: string }>(
          `insert into public.device_registrations (gym_id, membership_id, device_key_hash, label) values ($1, $2, $3, 'direct') returning id`,
          [GYM_A, membership, 'directInsertDeviceHash0001'],
        )).rows[0]!.id,
      );
    } finally {
      client.release();
    }
    // No pairing exists for it, so no code can approve it, from the member or from staff.
    assert.equal((await pool.query('select 1 from public.device_pairings where device_id = $1', [directId])).rowCount, 0);
    assert.equal((await approve(user, trusted, 'ABCD-EFGH')).status, 403);
    const staff = await recover(U.adminA, { device_ref: directId, pairing_code: 'ABCD-EFGH' });
    assert.deepEqual([staff.status, staff.body], [403, { error: 'invalid_pairing_code' }]);
    assert.equal((await pool.query('select status from public.device_registrations where id = $1', [directId])).rows[0].status, 'pending');
    // It does not count against the pending cap either.
    for (let i = 0; i < 3; i++) assert.equal((await register(user, newDeviceSecret())).outcome, 'pending_approval');
  });
});

describe('switch limit', () => {
  test('gym B allows one switch per window; the next is refused, older switches stop counting', async () => {
    const user = await newMember(SLUG_B, U.ownerB);
    const a = newDeviceSecret();
    const b = newDeviceSecret();
    const c = newDeviceSecret();
    await register(user, a, {}, SLUG_B);
    const rb = await register(user, b, {}, SLUG_B);
    assert.equal((await approve(user, a, rb.pairing!.code)).status, 200);
    const rc = await register(user, c);
    const limited = await approve(user, b, rc.pairing!.code);
    assert.deepEqual([limited.status, limited.body], [429, { error: 'device_switch_limit_reached', limit: 1 }]);
    assert.deepEqual((await verify(user, b)).body, { device: { state: 'trusted' } }, 'refused switch leaves trust unchanged');
    assert.deepEqual((await auditFor(pool, user)).filter((e) => e.action === 'device.replace_denied').map((e) => e.reason), ['device_switch_limit_reached']);

    await pool.query(`alter table public.device_switches disable trigger device_switches_append_only`);
    await pool.query(`update public.device_switches s set created_at = now() - interval '31 days'
                        from public.gym_memberships m where m.id = s.membership_id and m.user_id = $1`, [user]);
    await pool.query(`alter table public.device_switches enable trigger device_switches_append_only`);
    assert.equal((await approve(user, b, rc.pairing!.code)).status, 200);
  });
});

describe('staff-assisted recovery (lost phone)', () => {
  test('staff approve the pending device with its code after an in-person check; audited with the actor', async () => {
    const user = await newMember(SLUG_A, U.ownerA);
    const lost = newDeviceSecret();
    const replacement = newDeviceSecret();
    await register(user, lost);
    const reg = await register(user, replacement, { label: 'New phone' });

    const pending = await call('GET', '/api/staff/devices/pending', { as: U.staffA, gym: SLUG_A });
    const mine = (pending.body as { devices: { deviceRef: string; label: string; awaitingCode: boolean }[] }).devices.find((d) => d.label === 'New phone');
    assert.ok(mine?.awaitingCode);

    const unconfirmed = await call('POST', '/api/staff/devices/recover', { as: U.staffA, gym: SLUG_A, body: { device_ref: mine.deviceRef, pairing_code: reg.pairing!.code } });
    assert.equal(unconfirmed.status, 400, 'in-person confirmation is mandatory');
    const noCode = await recover(U.staffA, { device_ref: mine.deviceRef });
    assert.equal(noCode.status, 400, 'pairing code is mandatory');
    const byMember = await recover(U.memberA, { device_ref: mine.deviceRef, pairing_code: reg.pairing!.code });
    assert.deepEqual([byMember.status, byMember.body], [403, { error: 'forbidden_role' }]);
    const wrong = await recover(U.staffA, { device_ref: mine.deviceRef, pairing_code: 'ABCD-EFGH' });
    assert.deepEqual([wrong.status, wrong.body], [403, { error: 'invalid_pairing_code' }]);

    const ok = await recover(U.staffA, { device_ref: mine.deviceRef.toUpperCase(), pairing_code: reg.pairing!.code });
    assert.deepEqual([ok.status, ok.body], [200, { outcome: 'recovered' }]);
    assert.deepEqual((await verify(user, replacement)).body, { device: { state: 'trusted' } });
    assert.deepEqual(stateOf((await verify(user, lost)).body), { state: 'denied', reason: 'device_revoked' });

    const staffAudit = (await auditFor(pool, U.staffA)).find((e) => e.action === 'device.recovered');
    assert.equal(staffAudit?.gym_id, GYM_A);
    assert.deepEqual(staffAudit?.metadata, { method: 'staff_recovery', verification: 'in_person_and_pairing_code', over_limit: false });
    const ledger = await pool.query(`select s.method, s.approved_by from public.device_switches s
      join public.gym_memberships m on m.id = s.membership_id where m.user_id = $1`, [user]);
    assert.deepEqual(ledger.rows, [{ method: 'staff_recovery', approved_by: U.staffA }]);
  });

  test('a code for one device cannot recover another device', async () => {
    const user = await newMember(SLUG_A, U.ownerA);
    await register(user, newDeviceSecret());
    const first = await register(user, newDeviceSecret());
    const otherSecret = newDeviceSecret();
    await register(user, otherSecret);
    const res = await recover(U.staffA, { device_ref: await deviceId(otherSecret), pairing_code: first.pairing!.code });
    assert.deepEqual([res.status, res.body], [403, { error: 'invalid_pairing_code' }]);
  });

  test('over the switch limit: staff are refused, an admin may override with a recorded reason', async () => {
    const user = await newMember(SLUG_A, U.ownerA);
    const secrets = [newDeviceSecret(), newDeviceSecret(), newDeviceSecret(), newDeviceSecret()];
    await register(user, secrets[0]!);
    for (let i = 1; i <= 2; i++) {
      const reg = await register(user, secrets[i]!);
      assert.equal((await approve(user, secrets[i - 1], reg.pairing!.code)).status, 200);
    }
    const last = await register(user, secrets[3]!);
    const ref = await deviceId(secrets[3]!);

    const staff = await recover(U.staffA, { device_ref: ref, pairing_code: last.pairing!.code, override_reason: 'phone stolen' });
    assert.deepEqual([staff.status, staff.body], [429, { error: 'device_switch_limit_reached', limit: 2 }]);
    assert.equal((await recover(U.adminA, { device_ref: ref, pairing_code: last.pairing!.code })).status, 429);
    const admin = await recover(U.adminA, { device_ref: ref, pairing_code: last.pairing!.code, override_reason: 'phone stolen, police report seen' });
    assert.equal(admin.status, 200);
    const row = await pool.query(`select over_limit, override_reason from public.device_switches where to_device_id = $1`, [ref]);
    assert.deepEqual(row.rows, [{ over_limit: true, override_reason: 'phone stolen, police report seen' }]);
    assert.ok((await auditFor(pool, U.staffA)).some((e) => e.action === 'device.recovery_denied' && e.reason === 'device_switch_limit_reached'));
  });

  test('role hierarchy: staff cannot recover owner/admin/staff devices; admin cannot recover owner/admin; owner can', async () => {
    const pendingFor = async (userId: string, membershipId: string) => {
      const trusted = newDeviceSecret();
      const pending = newDeviceSecret();
      await register(userId, trusted, {}, SLUG_A);
      const reg = await register(userId, pending, {}, SLUG_A);
      return { ref: await deviceId(pending), code: reg.pairing!.code, membershipId };
    };
    const ownerDev = await pendingFor(U.ownerA, M.ownerA);
    const adminDev = await pendingFor(U.adminA, M.adminA);
    for (const [actor, dev] of [[U.staffA, ownerDev], [U.staffA, adminDev], [U.adminA, ownerDev]] as const) {
      const res = await recover(actor, { device_ref: dev.ref, pairing_code: dev.code });
      assert.deepEqual([res.status, res.body], [403, { error: 'target_role_not_allowed' }], actor);
    }
    // Staff do not even see higher-role devices in their pending list.
    const staffList = await call('GET', '/api/staff/devices/pending', { as: U.staffA, gym: SLUG_A });
    const refs = (staffList.body as { devices: { deviceRef: string }[] }).devices.map((d) => d.deviceRef);
    assert.ok(!refs.includes(ownerDev.ref) && !refs.includes(adminDev.ref));
    const ok = await recover(U.ownerA, { device_ref: adminDev.ref, pairing_code: adminDev.code });
    assert.equal(ok.status, 200);
  });

  test('staff cannot recover their own device, nor a device of another gym', async () => {
    await register(U.staffA, newDeviceSecret());
    const ownSecret = newDeviceSecret();
    const reg = await register(U.staffA, ownSecret);
    const res = await recover(U.staffA, { device_ref: await deviceId(ownSecret), pairing_code: reg.pairing!.code });
    assert.deepEqual([res.status, res.body], [403, { error: 'cannot_recover_own_device' }]);

    const cross = await recover(U.adminA, { device_ref: 'b4000000-0000-4000-8000-000000000004', pairing_code: 'ABCD-EFGH' });
    assert.deepEqual([cross.status, cross.body], [404, { error: 'device_not_found' }]);
    assert.equal((await pool.query(`select status from public.device_registrations where id = 'b4000000-0000-4000-8000-000000000004'`)).rows[0].status, 'pending');
    const list = await call('GET', '/api/staff/devices/pending', { as: U.adminA, gym: SLUG_A });
    assert.ok(!JSON.stringify(list.body).includes('b4000000-0000-4000-8000-000000000004'));
  });

  test('recovery is rate-limited per acting staff member', async () => {
    const { call: limitedCall } = harness(pool, { staff_recovery_user: { limit: 2, windowSeconds: 3600 } });
    const statuses: number[] = [];
    for (let i = 0; i < 3; i++) {
      const res = await limitedCall('POST', '/api/staff/devices/recover', {
        as: U.adminB, gym: SLUG_B, body: { device_ref: 'b4000000-0000-4000-8000-000000000004', pairing_code: 'ABCD-EFGH', identity_verified_in_person: true },
      });
      statuses.push(res.status);
    }
    assert.deepEqual(statuses, [403, 403, 429]);
  });
});
