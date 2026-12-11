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

test('the gate states that main has no UI or HTTP entrypoint, and package.json agrees', () => {
  const scripts = Object.keys(JSON.parse(read('package.json')).scripts as Record<string, string>);
  assert.ok(!scripts.some((s) => /^(start|dev|serve|preview)$/.test(s)),
    'an HTTP entrypoint was added: update PHASE1_RELEASE_GATE.md, OPERATIONS.md and the receptionist runbook before removing this guard');
  const flat = (doc: string) => doc.replace(/[*>]/g, '').replace(/\s+/g, ' ');
  for (const doc of [gate, ops]) assert.match(flat(doc), /no UI and no HTTP start script/);
  assert.match(flat(reception), /not built yet/);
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
