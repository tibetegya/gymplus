// Neon cutover preparation (docs/runbooks/NEON_CUTOVER_PREP.md): the env-only
// preflight fails closed and never echoes values, and the runbook keeps the
// production gate explicit. Fixture values are fake; no secrets.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, test } from 'node:test';
import { cutoverPreflight, preflightPassed, REQUIRED_INPUTS } from '../../scripts/lib/cutover-preflight.ts';

const root = new URL('../..', import.meta.url).pathname;
const SECRET = 'fixture-password-not-real-0003';
const READY: Record<string, string> = {
  CUTOVER_NEON_PROJECT_ID: 'fixture-project-123',
  CUTOVER_NEON_BRANCH: 'main',
  APP_ORIGIN: 'https://pilot.gymplus-fixture.ug',
  NEON_AUTH_BASE_URL: 'https://ep-fixture.neonauth.c-2.eu-central-1.aws.neon.tech/neondb/auth',
  GYMPLUS_DATABASE_URL: `postgresql://gymplus_app:${SECRET}@ep-fixture.c-2.eu-central-1.aws.neon.tech/neondb?sslmode=require`,
  CUTOVER_SMTP_PROVIDER: 'fixture-smtp',
  CUTOVER_SMTP_SENDER: 'auth@mail.gymplus-fixture.ug',
  CUTOVER_SIGNIN_DECISION: 'email-only',
  CUTOVER_SUPABASE_DATA: 'discard',
  CUTOVER_PILOT_PERFORMERS: 'engineer-a,manager-b',
  GYMPLUS_PASS_KEY: 'k'.repeat(31) + '<',
  OPS_ERASURE_LEDGER: '/secure/ops/ledger.jsonl',
};
const failing = (env: Record<string, string | undefined>) => cutoverPreflight(env).filter((c) => !c.ok).map((c) => c.name);
const rendered = (env: Record<string, string | undefined>) => JSON.stringify(cutoverPreflight(env));

describe('neon cutover preflight', () => {
  test('passes when every input is present and well-shaped, without echoing any value', () => {
    const checks = cutoverPreflight(READY);
    assert.deepEqual(checks.filter((c) => !c.ok), []);
    assert.ok(preflightPassed(checks));
    const out = JSON.stringify(checks);
    for (const value of Object.values(READY)) assert.ok(!out.includes(value), `echoed ${value}`);
  });

  test('refuses an empty environment, naming every required input', () => {
    assert.deepEqual(failing({}), [...REQUIRED_INPUTS]);
    assert.equal(preflightPassed(cutoverPreflight({})), false);
  });

  test('refuses any SUPABASE_* name, even when empty, and never prints its value', () => {
    for (const name of ['SUPABASE_URL', 'SUPABASE_SERVICE_ROLE_KEY', 'NEXT_PUBLIC_SUPABASE_ANON_KEY', 'VITE_SUPABASE_URL', 'supabase_url', 'Old_Supabase_Key', 'cutover_supabase_data']) {
      for (const value of ['legacy-value-xyz', '']) {
        assert.deepEqual(failing({ ...READY, [name]: value }), ['SUPABASE_*']);
        assert.ok(!rendered({ ...READY, [name]: 'legacy-value-xyz' }).includes('legacy-value-xyz'));
      }
    }
  });

  test('refuses template placeholders left from the runbook or .env.example', () => {
    for (const [name, value] of [
      ['APP_ORIGIN', 'https://app.example.ug'],
      ['NEON_AUTH_BASE_URL', 'https://ep-<endpoint>.neonauth.c-<n>.eu-central-1.aws.neon.tech/neondb/auth'],
      ['GYMPLUS_DATABASE_URL', 'postgresql://gymplus_app:...@ep-<endpoint>.eu-central-1.aws.neon.tech/neondb?sslmode=require'],
      ['GYMPLUS_PASS_KEY', 'replace-with-32-plus-random-characters'],
      ['CUTOVER_NEON_PROJECT_ID', '<PROD_NEON_PROJECT_ID>'],
      ['CUTOVER_SMTP_PROVIDER', 'TBD'],
      ['CUTOVER_PILOT_PERFORMERS', 'pending'],
    ]) assert.deepEqual(failing({ ...READY, [name!]: value }), [name], `${name}=${value}`);
  });

  test('refuses mis-shaped production inputs without echoing the database secret', () => {
    const db = (u: string) => ({ ...READY, GYMPLUS_DATABASE_URL: u });
    for (const env of [
      db(`postgresql://gymplus_app:${SECRET}@ep-fixture-pooler.c-2.eu-central-1.aws.neon.tech/neondb?sslmode=require`),
      db(`postgresql://neondb_owner:${SECRET}@ep-fixture.c-2.eu-central-1.aws.neon.tech/neondb?sslmode=require`),
      db(`postgresql://gymplus_app:${SECRET}@ep-fixture.c-2.eu-central-1.aws.neon.tech/neondb`),
      // pg-connection-string takes the last duplicate, so a leading require must not hide a later disable
      db(`postgresql://gymplus_app:${SECRET}@ep-fixture.c-2.eu-central-1.aws.neon.tech/neondb?sslmode=require&sslmode=disable`),
      db(`postgresql://gymplus_app:${SECRET}@ep-fixture.c-2.eu-central-1.aws.neon.tech/neondb?sslmode=disable&sslmode=require`),
      db(`postgresql://gymplus_app:${SECRET}@ep-fixture.c-2.eu-central-1.aws.neon.tech/neondb?sslmode=require&ssl=false`),
      db('not a url'),
    ]) {
      assert.deepEqual(failing(env), ['GYMPLUS_DATABASE_URL']);
      assert.ok(!rendered(env).includes(SECRET));
    }
    for (const [name, value] of [
      ['APP_ORIGIN', 'http://pilot.gymplus-fixture.ug'],
      ['APP_ORIGIN', 'https://localhost:8080'],
      ['APP_ORIGIN', 'https://app.localhost'],
      ['APP_ORIGIN', 'https://0.0.0.0'],
      ['APP_ORIGIN', 'https://10.0.0.5'],
      ['APP_ORIGIN', 'https://192.168.1.20'],
      ['APP_ORIGIN', 'https://[::1]'],
      ['APP_ORIGIN', 'https://[fd00::1]'],
      ['APP_ORIGIN', 'https://pilot.gymplus.test'],
      ['APP_ORIGIN', 'https://gym.local'],
      ['APP_ORIGIN', 'https://app.internal'],
      ['APP_ORIGIN', 'https://pilot.gymplus-fixture.ug/app'],
      ['NEON_AUTH_BASE_URL', 'http://ep-fixture.neonauth.c-2.eu-central-1.aws.neon.tech/neondb/auth'],
      ['NEON_AUTH_BASE_URL', 'https://auth.gymplus-fixture.ug/neondb/auth'],
      ['CUTOVER_SMTP_SENDER', 'auth@mail.myneon.app'],
      ['CUTOVER_SMTP_SENDER', 'not-an-address'],
      ['CUTOVER_SIGNIN_DECISION', 'sms'],
      ['CUTOVER_SIGNIN_DECISION', 'email-then-linked-phone'],
      ['CUTOVER_SIGNIN_DECISION', 'self-managed-better-auth'],
      ['CUTOVER_SUPABASE_DATA', 'keep'],
      ['GYMPLUS_PASS_KEY', 'short-key'],
      ['CUTOVER_PILOT_PERFORMERS', 'engineer-a'],
    ]) assert.deepEqual(failing({ ...READY, [name!]: value }), [name], `${name}=${value}`);
  });

  test('the CLI exits 1 and prints BLOCKED on refusal, 0 with the not-an-approval notice on pass', () => {
    const run = (env: Record<string, string>) => spawnSync(process.execPath, [join(root, 'scripts/neon-cutover-preflight.ts')], {
      env: { PATH: process.env.PATH ?? '', ...env }, encoding: 'utf8',
    });
    const blocked = run({ ...READY, SUPABASE_URL: 'legacy-value-xyz' });
    assert.equal(blocked.status, 1);
    assert.match(blocked.stdout, /FAIL SUPABASE_\*: still set: SUPABASE_URL/);
    assert.match(blocked.stdout, /preflight: BLOCKED/);
    const ok = run(READY);
    assert.equal(ok.status, 0, ok.stdout + ok.stderr);
    assert.match(ok.stdout, /NOT a go-live approval/);
    for (const out of [blocked.stdout, ok.stdout]) {
      assert.ok(!out.includes(SECRET) && !out.includes('legacy-value-xyz'));
    }
  });
});

describe('neon cutover preparation runbook', () => {
  const doc = readFileSync(join(root, 'docs/runbooks/NEON_CUTOVER_PREP.md'), 'utf8');
  const gate = readFileSync(join(root, 'docs/release/PHASE1_RELEASE_GATE.md'), 'utf8');

  test('keeps production and the pilot explicitly BLOCKED and separates preparation from the live cutover', () => {
    assert.match(doc.split('\n').slice(0, 6).join('\n'), /Production cutover: BLOCKED\. Pilot go-live: BLOCKED\./);
    assert.match(doc, /## 4\. Safe preparation \(allowed now, no production writes\)/);
    assert.match(doc, /## 5\. Live cutover sequence \(owner-approved window only; NOT executed\)/);
    assert.doesNotMatch(doc, /cutover (is )?(complete|done|live)|production is live/i);
    assert.match(gate, /\*\*Pilot go-live: BLOCKED\.\*\*/);
    assert.match(gate, /NEON_CUTOVER_PREP\.md/);
  });

  test('documents every preflight input and covers every required topic', () => {
    for (const name of REQUIRED_INPUTS) assert.ok(doc.includes(`\`${name}\``), `${name} undocumented`);
    for (const topic of [/custom SMTP/, /gymplus_app/, /not portable/, /Outbox drain/, /SUPABASE_\*/, /Rollback checkpoints/, /SMS/, /Observability and staged pilot verification/, /Evidence log/]) {
      assert.match(doc, topic);
    }
  });

  test('every gate G0-G8 has go criteria, evidence and a no-go action; every live step names an owner and evidence', () => {
    for (let n = 0; n <= 8; n++) {
      const row = doc.split('\n').find((l) => l.startsWith(`| **G${n}**`));
      assert.ok(row, `G${n} missing`);
      assert.equal(row!.split('|').slice(1, -1).filter((c) => c.trim()).length, 4, `G${n} incomplete`);
    }
    for (let n = 1; n <= 9; n++) {
      const row = doc.split('\n').find((l) => l.startsWith(`| C${n} |`));
      assert.ok(row, `C${n} missing`);
      assert.equal(row!.split('|').slice(1, -1).filter((c) => c.trim()).length, 6, `C${n} incomplete`);
    }
    for (const rc of ['RC1', 'RC2', 'RC3', 'RC4', 'RC5']) assert.match(doc, new RegExp(`\\*\\*${rc}\\*\\*:`));
  });

  test('every documented Neon restore to ^self preserves the pre-rollback branch (--preserve-under-name is mandatory)', () => {
    let restores = 0;
    for (const file of ['docs/runbooks/NEON_CUTOVER_PREP.md', 'docs/adr/0006-supabase-to-neon-migration.md', 'docs/runbooks/OPERATIONS.md']) {
      const text = readFileSync(join(root, file), 'utf8');
      for (const [command] of text.matchAll(/neon branches restore [^`]*\^self[^`]*/g)) {
        restores += 1;
        assert.match(command, /--preserve-under-name \S+/, `${file}: ${command}`);
      }
    }
    assert.ok(restores >= 2, 'the runbook and ADR rollback commands are checked');
  });

  test('cites only M-* checks that exist in the release gate and does not add new ones', () => {
    const ids = new Set(gate.split('\n').filter((l) => /^\| M-[A-Z-]+ \|/.test(l)).map((l) => l.split('|')[1]!.trim()));
    for (const [id] of doc.matchAll(/\bM-[A-Z][A-Z-]*[A-Z]\b/g)) assert.ok(ids.has(id), `${id} is not a release-gate row`);
  });
});
