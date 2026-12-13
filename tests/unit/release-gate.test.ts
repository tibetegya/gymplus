// W5: keeps the release gate and runbooks honest. Every test file the gate
// cites must exist and every quoted test title must appear in it; every
// acceptance criterion of every Phase 1 issue has a row; the runbooks cover
// the required topics and the receptionist copy matches the server's.
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { ACCESS_RECEPTION_COPY } from '../../src/domain/access.ts';

const root = new URL('../..', import.meta.url).pathname;
const read = (p: string) => readFileSync(join(root, p), 'utf8');
const gate = read('docs/release/PHASE1_RELEASE_GATE.md');
const reception = read('docs/runbooks/RECEPTIONIST_PILOT_RUNBOOK.md');
const ops = read('docs/runbooks/OPERATIONS.md');

test('every Phase 1 acceptance criterion (W1-W5, P1) has a row in the release gate', () => {
  for (const unit of ['W1', 'W2', 'W3', 'W4', 'W5', 'P1']) {
    for (let n = 1; n <= 5; n++) assert.match(gate, new RegExp(`^\\| ${unit}-AC${n} \\|`, 'm'), `${unit}-AC${n} missing`);
  }
});

test('every cited test file exists and every quoted test title appears in it', () => {
  let cited = 0;
  for (const line of gate.split('\n').filter((l) => /^\| (W\d|P1)-AC\d \|/.test(l))) {
    const proof = line.split('|')[3]!;
    for (const segment of proof.split(';')) {
      const path = /`(tests\/[^`]+?\.test\.ts)`/.exec(segment)?.[1];
      if (!path) continue;
      assert.ok(existsSync(join(root, path)), `${path} does not exist`);
      const source = read(path);
      for (const [, title] of segment.matchAll(/"([^"]+)"/g)) {
        cited += 1;
        assert.ok(source.includes(title!), `${path} has no test titled like "${title}"`);
      }
    }
  }
  assert.ok(cited >= 60, `only ${cited} test titles cited`);
});

test('the PWA shell and HTTP entrypoint exist, the docs say how to run them, and say they are not yet proven on the production Neon branch', () => {
  const scripts = JSON.parse(read('package.json')).scripts as Record<string, string>;
  assert.equal(scripts.start, 'node src/server/main.ts');
  assert.equal(scripts.dev, 'node scripts/dev.ts');
  for (const file of ['src/server/main.ts', 'src/server/http.ts', 'src/web/index.html', 'src/web/app.ts', 'src/web/sync.ts', 'src/web/sw.ts']) {
    assert.ok(existsSync(join(root, file)), file);
  }
  const flat = (doc: string) => doc.replace(/[*>`]/g, '').replace(/\s+/g, ' ');
  for (const doc of [gate, ops, reception, read('README.md')]) {
    assert.doesNotMatch(flat(doc), /no UI and no HTTP start script|not built yet|needs PWA/, 'stale "no PWA" wording');
  }
  assert.match(ops, /## 12\. Running the app \(PWA and HTTP entrypoint\)/);
  for (const step of ['npm run dev', 'npm start', 'GYMPLUS_DATABASE_URL', 'NEON_AUTH_BASE_URL', 'APP_ORIGIN', 'TRUSTED_PROXY_HOPS', 'METRICS_PORT']) {
    assert.ok(ops.includes(step), `OPERATIONS §12 lacks ${step}`);
  }
  assert.match(flat(gate), /not yet run against the production Neon branch/);
  assert.match(flat(gate), /production cutover is itself blocked on M-NEON-AUTH/);
  assert.match(flat(reception), /not yet been run on the real pilot system/);
});

test('the gate opens with an explicit "Pilot go-live: BLOCKED" headline while any manual check is unsigned', () => {
  const firstLines = gate.split('\n').slice(0, 12).join('\n');
  const rows = gate.split('\n').filter((l) => /^\| M-[A-Z-]+ \|/.test(l));
  const unsigned = rows.filter((l) => / pending \|/.test(l));
  if (unsigned.length > 0) {
    assert.match(firstLines, /\*\*Pilot go-live: BLOCKED\.\*\*/, 'headline must say go-live is BLOCKED while M-* rows are pending');
    assert.match(gate, /\| \*\*Pilot go-live\*\* \| \*\*BLOCKED\*\*/);
  }
  assert.doesNotMatch(gate, /go-live: (READY|APPROVED|GO)\b/i);
});

test('every manual check has a named owner and dated execution and sign-off fields, and every cited M-* check exists', () => {
  const rows = gate.split('\n').filter((l) => /^\| M-[A-Z-]+ \|/.test(l));
  assert.equal(rows.length, 17);
  const ids = rows.map((l) => l.split('|')[1]!.trim());
  for (const row of rows) {
    const cells = row.split('|').slice(1, -1).map((c) => c.trim());
    assert.equal(cells.length, 7, row);
    const [id, , owner, performer, executed, signed, status] = cells as [string, string, string, string, string, string, string];
    assert.equal(owner, '`tibetegya`', `${id}: accountable owner must be named`);
    assert.ok(performer.length > 3, `${id}: performed-by role missing`);
    for (const [field, value] of [['executed on', executed], ['signed off', signed]] as const) {
      assert.ok(value === 'pending' || /\d{4}-\d{2}-\d{2}/.test(value), `${id}: ${field} must be "pending" or carry a YYYY-MM-DD date, got "${value}"`);
    }
    assert.ok(status === '**Go-live blocker**' || /signed/i.test(status), `${id}: status`);
  }
  const cited = new Set([...gate.matchAll(/\bM-[A-Z][A-Z-]*[A-Z]\b/g)].map((m) => m[0]));
  for (const id of cited) assert.ok(ids.includes(id), `${id} is cited but has no manual-check row`);
});

test('runbooks cover every required topic', () => {
  for (const topic of [/Onboarding a new member/, /Device recovery/, /Daily check-in/, /Refusals/, /live pass/i, /Outages and recovery/, /Escalation/, /erasure/i, /Rehearsal script/]) {
    assert.match(reception, topic, `receptionist runbook lacks ${topic}`);
  }
  for (const topic of [/Backup and restore/, /npm run db:verify/, /Retention and deletion/, /Member erasure procedure/, /Pilot configuration/, /Observability/,
    /Support and debugging/, /Incident severity and escalation/, /openGym fork, AGPL and media boundary/, /Post-pilot follow-ups/, /PWA shell and flush triggers/]) {
    assert.match(ops, topic, `operations runbook lacks ${topic}`);
  }
});

test('the receptionist runbook uses the exact tablet copy for every decision', () => {
  for (const [reason, copy] of Object.entries(ACCESS_RECEPTION_COPY)) assert.ok(reception.includes(copy), `${reason}: "${copy}" missing`);
});

test('the operational checklist pins the published openGym fork and the media inventory', () => {
  const pin = JSON.parse(read('docs/licensing/opengym.pin.json'));
  assert.ok(ops.includes(pin.commit) && ops.includes(pin.fork.repository), 'OPERATIONS §10 must name the pinned commit and the published fork');
  assert.match(ops, /exercise-media-inventory\.json/);
});

test('no Supabase runtime dependency is left (ADR 0006): packages, env template, server and client code', () => {
  const pkg = JSON.parse(read('package.json')) as { dependencies?: Record<string, string>; devDependencies?: Record<string, string> };
  for (const name of Object.keys({ ...pkg.dependencies, ...pkg.devDependencies })) assert.doesNotMatch(name, /supabase/i, name);
  assert.doesNotMatch(read('.env.example'), /^\s*#?\s*(NEXT_PUBLIC_)?SUPABASE_[A-Z_]*=/m, '.env.example still documents a Supabase variable');
  assert.ok(!existsSync(join(root, 'supabase')), 'the supabase/ directory is gone (db/ replaces it)');
  for (const file of ['src/server/main.ts', 'src/server/http.ts', 'src/server/onboarding/auth.ts', 'src/web/auth.ts', 'src/web/app.ts', 'src/server/access/feed.ts']) {
    assert.doesNotMatch(read(file).replace(/^\s*\/\/.*$/gm, ''), /supabase|\/auth\/v1|apikey/i, `${file} still talks to Supabase`);
  }
  assert.match(read('neon.ts'), /auth: true/);
  assert.doesNotMatch(read('neon.ts').replace(/^\s*\/\/.*$/gm, ''), /dataApi/, 'the Data API stays off (ADR 0006 §7)');
});
