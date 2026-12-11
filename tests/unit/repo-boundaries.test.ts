// Static guards: secrets stay server-only; the AGPL/media boundary is documented
// with the exact pin and attribution (AC5).
import assert from 'node:assert/strict';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';
import { test } from 'node:test';
import { validateMediaInventory } from '../../src/domain/media-inventory.ts';

const root = new URL('../..', import.meta.url).pathname;
const read = (p: string) => readFileSync(join(root, p), 'utf8');

function walk(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    if (['node_modules', '.git'].includes(name)) return [];
    const full = join(dir, name);
    return statSync(full).isDirectory() ? walk(full) : [full];
  });
}

const OPENGYM_SHA = '97f0c91925106f505838e22e7cdc9ce49a323deb';

test('service-role credentials are referenced only from server-only code, docs and config templates', () => {
  const allowed = [/^src\/server\//, /^docs\//, /^\.env\.example$/, /^README\.md$/, /^tests\//, /^\.github\//, /^eslint\.config\.mjs$/];
  for (const file of walk(root)) {
    const rel = relative(root, file);
    if (allowed.some((re) => re.test(rel))) continue;
    if (!/\.(ts|tsx|js|mjs|json|sql|ya?ml)$/.test(rel)) continue;
    const text = readFileSync(file, 'utf8');
    assert.doesNotMatch(text, /SERVICE_ROLE_KEY/, `${rel} references the service-role key outside src/server`);
  }
});

test('no NEXT_PUBLIC_ variable carries a secret', () => {
  for (const file of walk(root)) {
    const rel = relative(root, file);
    if (rel.startsWith('tests/') || rel.startsWith('src/server/')) continue;
    if (!/\.(ts|tsx|js|mjs|json|ya?ml|example)$/.test(rel)) continue;
    assert.doesNotMatch(readFileSync(file, 'utf8'), /NEXT_PUBLIC_[A-Z_]*(SERVICE|SECRET)/, rel);
  }
});

test('openGym boundary doc pins the exact release, commit, licence and media terms', () => {
  const doc = read('docs/licensing/OPENGYM_BOUNDARY.md');
  for (const needle of [OPENGYM_SHA, 'v1.4.6', 'DuarteSantos8/openGym', 'AGPL-3.0', 'Gym visual', 'gymvisual.com', 'MuscleMap', 'ExerciseDB']) {
    assert.ok(doc.includes(needle), `OPENGYM_BOUNDARY.md must mention ${needle}`);
  }
  const notices = read('THIRD_PARTY_NOTICES.md');
  assert.ok(notices.includes(OPENGYM_SHA) && notices.includes('Duarte Santos'), 'attribution missing from THIRD_PARTY_NOTICES.md');
  const pin = JSON.parse(read('docs/licensing/opengym.pin.json'));
  assert.deepEqual(
    { repo: pin.repository, tag: pin.tag, commit: pin.commit, license: pin.license },
    { repo: 'https://github.com/DuarteSantos8/openGym', tag: 'v1.4.6', commit: OPENGYM_SHA, license: 'AGPL-3.0-only' },
  );
});

test('committed exercise-media inventory satisfies the provenance contract', () => {
  assert.deepEqual(validateMediaInventory(JSON.parse(read('docs/licensing/exercise-media-inventory.json'))), []);
});

test('media inventory validator rejects unlicensed or openGym/Gym visual media', () => {
  const good = {
    id: 'squat-front-01', exercise_ref: 'gymplus:squat', uri: 'r2://gymplus-media/squat-front-01.mp4',
    sha256: 'a'.repeat(64), source: 'custom_recorded', creator: 'Gymplus studio', license: 'LicenseRef-Gymplus-Owned',
    license_ref: 'contracts/media-2026-01', commercial_use_approved: true, attribution: null,
    approved_by: 'licensing-owner', approved_on: '2026-12-11',
  };
  assert.deepEqual(validateMediaInventory({ schema_version: 1, entries: [good] }), []);
  const errs = (patch: object) => validateMediaInventory({ schema_version: 1, entries: [{ ...good, ...patch }] });
  assert.ok(errs({ commercial_use_approved: false }).length > 0);
  assert.ok(errs({ creator: 'Gym visual' }).some((e) => e.includes('not licensed')));
  assert.ok(errs({ uri: 'vendor/opengym/catalogue/media/0001.gif' }).some((e) => e.includes('not licensed')));
  assert.ok(errs({ source: 'licensed_third_party', attribution: null }).some((e) => e.includes('attribution')));
  assert.ok(errs({ license: '' }).length > 0);
});
