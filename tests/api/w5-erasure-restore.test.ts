// W5 release gate: a restore from an older backup must not bring back an
// erased member's personal data or access (OPERATIONS.md §6 step 3, §7).
//
// Two clones of the same fixture database stand in for "production" and "the
// last nightly dump taken before the erasure". The erasure runs on
// production through the ops path (ledger first, then database). The older
// copy still holds the member's name, phone, active membership and trusted
// device, and a check-in there is granted: that is the hazard. Replaying the
// off-database ledger into the restored copy must remove all of it, the
// verify step must pass, the member's device must be denied at the desk and a
// new join must be refused. (db:verify proves the same over a real
// pg_dump/pg_restore round trip.)
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, describe, test } from 'node:test';
import type pg from 'pg';
import { hashDeviceSecret } from '../../src/server/onboarding/devices.ts';
import { erasureStatus, readErasureLedger, recordAndErase, replayErasures, verifyErasures } from '../../src/server/ops.ts';
import { DESK_A } from '../helpers/access.ts';
import { DEV, U } from '../helpers/db.ts';
import { freshDatabase, newDeviceSecret, SLUG_A, SLUG_B } from '../helpers/onboarding.ts';
import { idem, pilotHarness } from '../helpers/pilot.ts';

const production = await freshDatabase();
const olderBackup = await freshDatabase();
const dir = mkdtempSync(join(tmpdir(), 'gymplus-w5-ledger-'));
const ledger = join(dir, 'erasure-ledger.jsonl');
after(() => rmSync(dir, { recursive: true, force: true }));

// The fixture member's phone holds a device secret we know, in both copies.
const memberDevice = newDeviceSecret();
for (const db of [production, olderBackup]) {
  await db.query('update public.device_registrations set device_key_hash = $1 where id = $2', [hashDeviceSecret(memberDevice), DEV.memberA]);
}

const tablets = new Map<pg.Pool, string>();
async function checkIn(db: pg.Pool): Promise<{ status: number; decision?: string; reason?: string | null }> {
  const h = pilotHarness(db);
  let tablet = tablets.get(db);
  if (!tablet) {
    tablet = newDeviceSecret();
    await h.call('POST', '/api/me/devices', { as: U.staffA, gym: SLUG_A, body: { device_secret: tablet } });
    tablets.set(db, tablet);
  }
  const issued = await h.call('POST', '/api/reception/challenges', { as: U.staffA, gym: SLUG_A, device: tablet, body: { desk_ref: DESK_A } });
  assert.equal(issued.status, 201, JSON.stringify(issued.body));
  const res = await h.call('POST', '/api/access/check-in', {
    as: U.memberA, device: memberDevice, body: { challenge: (issued.body as { challenge: string }).challenge, idempotency_key: idem() },
  });
  const body = res.body as { decision?: string; reason?: string | null };
  return { status: res.status, decision: body.decision, reason: body.reason };
}

describe('restore from a backup taken before an erasure', () => {
  test('the erasure is ledgered first, then applied on production', async () => {
    const result = await recordAndErase(production, ledger, U.memberA, 'DPR-2026-0042');
    assert.equal(result.memberships_ended, 1);
    const entries = readErasureLedger(ledger);
    assert.deepEqual(entries.map((e) => [e.user_id, e.request_ref]), [[U.memberA, 'DPR-2026-0042']]);
    const raw = readFileSync(ledger, 'utf8');
    assert.doesNotMatch(raw, /Fixture|\+256|@|phone/i, 'the ledger holds ids and ticket refs only');
    assert.equal(statSync(ledger).mode & 0o777, 0o600);
    assert.deepEqual(await verifyErasures(production, entries), []);
  });

  test('the older copy still has the member\'s PII and access: verify refuses to let service resume', async () => {
    const status = await erasureStatus(olderBackup, U.memberA);
    assert.equal(status.tombstoned, false);
    assert.equal(status.profile_pii, true);
    assert.equal(status.open_memberships, 1);
    assert.ok(status.usable_devices >= 1);
    // The hazard, concretely: before replay the erased member would be let in
    // (and a named reception row is written).
    assert.deepEqual(await checkIn(olderBackup), { status: 200, decision: 'granted', reason: null });
    const failures = await verifyErasures(olderBackup, readErasureLedger(ledger));
    assert.equal(failures.length, 1);
    assert.equal(failures[0]!.request_ref, 'DPR-2026-0042');
  });

  test('replaying the ledger removes the PII and access again, and verify passes', async () => {
    const entries = readErasureLedger(ledger);
    const replay = await replayErasures(olderBackup, entries);
    assert.deepEqual(replay, { replayed: 1, changed: 1 });
    assert.deepEqual(await verifyErasures(olderBackup, entries), []);
    assert.deepEqual(await erasureStatus(olderBackup, U.memberA), {
      tombstoned: true, profile_pii: false, open_memberships: 0, live_entitlements: 0, usable_devices: 0, pairings: 0, reception_display_names: 0,
    });
    const profile = await olderBackup.query('select full_name, phone_e164 from public.profiles where id = $1', [U.memberA]);
    assert.deepEqual(profile.rows, [{ full_name: null, phone_e164: null }]);
    const named = await olderBackup.query(
      `select count(*)::int as n from public.reception_events e join public.access_decisions a on a.id = e.decision_id
        where a.user_id = $1 and e.member_display_name is not null`, [U.memberA]);
    assert.equal(named.rows[0].n, 0);
    // Replaying twice is harmless.
    assert.deepEqual(await replayErasures(olderBackup, entries), { replayed: 1, changed: 0 });
  });

  test('after replay the member\'s phone is refused at the desk and a new join is refused', async () => {
    const res = await checkIn(olderBackup);
    assert.equal(res.status, 403);
    assert.equal(res.decision, 'denied');
    const h = pilotHarness(olderBackup);
    const qr = ((await h.call('POST', '/api/staff/join-tokens/rotate', { as: U.ownerB, gym: SLUG_B })).body as { token: string }).token;
    const join = await h.call('POST', '/api/join', { as: U.memberA, body: { via: 'qr', token: qr } });
    assert.deepEqual([join.status, (join.body as { error: string }).error], [403, 'account_erased']);
  });

  test('a malformed ledger is an error, never a silent skip', async () => {
    const bad = join(dir, 'bad.jsonl');
    writeFileSync(bad, `${JSON.stringify({ user_id: U.memberA, request_ref: 'DPR-1' })}\n{"user_id":"Jane Doe","request_ref":"x"}\n`);
    assert.throws(() => readErasureLedger(bad), /line 2 is invalid/);
    assert.throws(() => readErasureLedger(join(dir, 'missing.jsonl')), /not found/);
  });
});
