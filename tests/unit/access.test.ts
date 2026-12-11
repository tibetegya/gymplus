// W4 client-safe contracts: challenge parsing, next actions, copy, display-name
// minimisation and the live-pass code.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import {
  ACCESS_DENIAL_REASONS,
  ACCESS_MEMBER_COPY,
  ACCESS_RECEPTION_COPY,
  CHALLENGE_REJECTIONS,
  challengeUrl,
  NEXT_ACTION_FOR,
  nextActionFor,
  parseScannedChallenge,
  receptionDisplayName,
} from '../../src/domain/access.ts';
import { DEVICE_DENIAL_REASONS } from '../../src/domain/onboarding.ts';
import { hashChallenge, newChallenge } from '../../src/server/access/challenges.ts';
import { loadPassKey } from '../../src/server/access/config.ts';
import { passCode } from '../../src/server/access/pass.ts';
import { SecretValue } from '../../src/server/env.ts';

const VALID = `gpc_${'A'.repeat(43)}`;

test('only a live-challenge shape is accepted from the scanner, as URL fragment or bare token', () => {
  assert.equal(parseScannedChallenge(VALID), VALID);
  assert.equal(parseScannedChallenge(challengeUrl('https://app.gymplus.invalid/', VALID)), VALID);
  assert.equal(challengeUrl('https://app.gymplus.invalid/', VALID), `https://app.gymplus.invalid/check-in#${VALID}`);
  for (const bad of [null, 42, '', 'gpc_short', `gpj_${'A'.repeat(43)}`, 'ABC-123', `${VALID}x`, `https://x/#${VALID}#`, 'x'.repeat(400)]) {
    assert.equal(parseScannedChallenge(bad), null, String(bad));
  }
  const c = newChallenge();
  assert.match(c, /^gpc_[A-Za-z0-9_-]{43}$/);
  assert.notEqual(c, newChallenge());
  assert.match(hashChallenge(c), /^[A-Za-z0-9_-]{43}$/);
  assert.ok(!hashChallenge(c).includes(c.slice(4)));
});

test('every denial and rejection has a next action and member copy; tablet copy covers every decision', () => {
  for (const reason of [...ACCESS_DENIAL_REASONS, ...CHALLENGE_REJECTIONS]) {
    assert.ok(NEXT_ACTION_FOR[reason], reason);
    assert.ok(ACCESS_MEMBER_COPY[reason].length > 10, reason);
    assert.notEqual(nextActionFor(reason), 'enter');
  }
  for (const reason of ACCESS_DENIAL_REASONS) assert.ok(ACCESS_RECEPTION_COPY[reason], reason);
  assert.equal(nextActionFor(null), 'enter');
  // W2's device denials are a subset of W4's, with the same names.
  for (const reason of DEVICE_DENIAL_REASONS) assert.ok((ACCESS_DENIAL_REASONS as readonly string[]).includes(reason), reason);
});

test('the decision vocabulary matches the database check constraint', () => {
  const sql = readFileSync(new URL('../../supabase/migrations/20261214000000_w4_reception_access.sql', import.meta.url), 'utf8');
  const block = /reason\s+text check \(reason is null or reason in \(([^)]*)\)\)/.exec(sql)![1]!;
  const inSql = [...block.matchAll(/'([a-z_]+)'/g)].map((m) => m[1]).sort();
  assert.deepEqual(inSql, [...ACCESS_DENIAL_REASONS].sort());
});

test('display names are minimised to first name + last initial', () => {
  assert.equal(receptionDisplayName('Grace Nakato Achieng'), 'Grace A.');
  assert.equal(receptionDisplayName('Okello'), 'Okello');
  assert.equal(receptionDisplayName('  amina  ssebagala '), 'amina S.');
  assert.equal(receptionDisplayName(''), null);
  assert.equal(receptionDisplayName(null), null);
});

test('pass codes rotate per window, differ per member and key, and need the server key', () => {
  const key = new SecretValue('k'.repeat(40));
  const a = passCode(key, 'm1', 100);
  assert.match(a, /^[A-Z2-9]{3}-[A-Z2-9]{3}$/);
  assert.equal(a, passCode(key, 'm1', 100));
  const windows = new Set(Array.from({ length: 20 }, (_, i) => passCode(key, 'm1', 100 + i)));
  assert.ok(windows.size >= 19);
  assert.notEqual(a, passCode(key, 'm2', 100));
  assert.notEqual(a, passCode(new SecretValue('j'.repeat(40)), 'm1', 100));
});

test('the pass key is required, long enough, and never printed', () => {
  assert.throws(() => loadPassKey({}), /GYMPLUS_PASS_KEY/);
  assert.throws(() => loadPassKey({ GYMPLUS_PASS_KEY: 'short' }), /GYMPLUS_PASS_KEY/);
  const key = loadPassKey({ GYMPLUS_PASS_KEY: 's'.repeat(32) });
  assert.equal(String(key), '[REDACTED]');
  assert.equal(JSON.stringify({ key }), '{"key":"[REDACTED]"}');
});
