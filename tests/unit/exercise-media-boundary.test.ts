// W3 media / licence boundary: upstream openGym media never passes through,
// only approved inventory media or the placeholder is served, the adapter is
// pinned to the exact upstream commit, and no AGPL source or media file is
// committed to this repository.
import assert from 'node:assert/strict';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';
import { describe, test } from 'node:test';
import { OPENGYM_FORK, OPENGYM_PIN } from '../../src/domain/exercise-catalog.ts';
import {
  assertApprovedMediaUrl,
  createInventoryMediaProvider,
  MediaBoundaryError,
  mediaFor,
  NO_APPROVED_MEDIA,
  PLACEHOLDER_MEDIA,
} from '../../src/domain/exercise-media.ts';
import { CatalogUnavailableError, createOpenGymCatalogProvider, mapOpenGymExercise } from '../../src/server/workouts/opengym-adapter.ts';
import { FORK_SOURCE, staticCatalog, UPSTREAM_EXERCISES } from '../helpers/workouts.ts';

const root = new URL('../..', import.meta.url).pathname;
const APPROVED = {
  id: 'squat-front-01', exercise_ref: 'opengym:barbell-back-squat', uri: 'r2://gymplus-media/squat-front-01.mp4',
  sha256: 'a'.repeat(64), source: 'custom_recorded', creator: 'Gymplus studio', license: 'LicenseRef-Gymplus-Owned',
  license_ref: 'contracts/media-2026-01', commercial_use_approved: true, attribution: null,
  approved_by: 'licensing-owner', approved_on: '2026-12-11',
};
const toCdn = (e: { uri: string }) => e.uri.replace('r2://gymplus-media/', 'https://media.gymplus.invalid/');

describe('catalogue adapter drops upstream media', () => {
  test('served catalogue contains no upstream media field, path, host or URL — only the placeholder', async () => {
    const catalog = await staticCatalog().catalog();
    const text = JSON.stringify(catalog);
    for (const forbidden of ['catalogue/media', 'gymvisual', 'gifUrl', 'gif_url', '.gif', '.jpg', 'images', 'raw.githubusercontent', 'animation']) {
      assert.ok(!text.toLowerCase().includes(forbidden.toLowerCase()), `catalogue leaked ${forbidden}`);
    }
    assert.equal(catalog.exercises.length, 2);
    for (const e of catalog.exercises) assert.deepEqual(e.media, PLACEHOLDER_MEDIA);
    const squat = catalog.exercises.find((e) => e.ref === 'opengym:barbell-back-squat')!;
    assert.deepEqual(squat.instructions, ['Brace, sit down between your hips, drive up.'], 'free text pointing at media is dropped');
    assert.equal(squat.text_license, 'AGPL-3.0-only');
    assert.equal(catalog.exercises.find((e) => e.ref === 'opengym:push-up')!.text_license, 'MIT', 'ExerciseDB text keeps its MIT licence');
  });

  test('catalogue carries the attribution, the exact upstream pin and the modified-source link (AGPL §13)', async () => {
    const { source } = await staticCatalog().catalog();
    assert.deepEqual(source.upstream, OPENGYM_PIN);
    assert.match(source.attribution, /openGym — Copyright \(C\) 2026 Duarte Santos — licensed under the GNU AGPL v3\.0/);
    assert.equal(source.modified_source_url, `${FORK_SOURCE.source_url}`);
    assert.equal(source.modified_source_commit, FORK_SOURCE.source_commit);
  });

  test('fork reporting another upstream commit, or no source link, makes the catalogue unavailable (fail closed)', async () => {
    const fork = (meta: Record<string, unknown>) =>
      createOpenGymCatalogProvider({
        baseUrl: 'http://fork.invalid',
        fetch: (async (url: URL) =>
          new Response(JSON.stringify(String(url).endsWith('/meta') ? meta : { exercises: UPSTREAM_EXERCISES }))) as unknown as typeof fetch,
      });
    const good = { upstream_commit: OPENGYM_PIN.commit, ...FORK_SOURCE };
    assert.equal((await fork(good).catalog()).exercises.length, 2);
    for (const [meta, reason] of [
      [{ ...good, upstream_commit: '0'.repeat(40) }, 'pin_mismatch'],
      [{ ...good, source_url: 'http://insecure.invalid/fork' }, 'invalid_fork_response'],
      [{ ...good, source_commit: undefined }, 'invalid_fork_response'],
      [{ ...good, source_url: 'https://github.com/someone-else/opengym' }, 'source_mismatch'],
    ] as const) {
      await assert.rejects(fork(meta).catalog(), (e: CatalogUnavailableError) => e.reason === reason);
    }
    const down = createOpenGymCatalogProvider({ baseUrl: 'http://fork.invalid', fetch: (async () => Promise.reject(new Error('ECONNREFUSED'))) as never });
    await assert.rejects(down.catalog(), (e: CatalogUnavailableError) => e.reason === 'fork_unreachable');
  });

  test('entries without a safe id or name are skipped', () => {
    assert.equal(mapOpenGymExercise({ id: '../etc', name: 'x' }, NO_APPROVED_MEDIA), null);
    assert.equal(mapOpenGymExercise({ id: 'ok', name: 'https://gymvisual.com/x.gif' }, NO_APPROVED_MEDIA), null);
    assert.equal(mapOpenGymExercise(['nope'], NO_APPROVED_MEDIA), null);
  });
});

describe('approved media provider', () => {
  test('approved inventory media is served with its licence; everything else falls back to the placeholder', async () => {
    const media = createInventoryMediaProvider({ schema_version: 1, entries: [APPROVED] }, toCdn);
    const catalog = await createOpenGymCatalogProvider({
      baseUrl: 'http://fork.invalid',
      media,
      fetch: (async (url: URL) =>
        new Response(JSON.stringify(String(url).endsWith('/meta') ? { upstream_commit: OPENGYM_PIN.commit, ...FORK_SOURCE } : { exercises: UPSTREAM_EXERCISES }))) as unknown as typeof fetch,
    }).catalog();
    assert.deepEqual(catalog.exercises.find((e) => e.ref === 'opengym:barbell-back-squat')!.media, {
      kind: 'approved', asset_id: 'squat-front-01', url: 'https://media.gymplus.invalid/squat-front-01.mp4', license: 'LicenseRef-Gymplus-Owned', attribution: null,
    });
    assert.deepEqual(catalog.exercises.find((e) => e.ref === 'opengym:push-up')!.media, PLACEHOLDER_MEDIA);
  });

  test('an inventory with any unapproved or Gym visual entry is refused as a whole (fail closed)', () => {
    for (const bad of [
      { ...APPROVED, commercial_use_approved: false },
      { ...APPROVED, creator: 'Aliaksandr Makatserchyk / Gym visual' },
      { ...APPROVED, uri: 'vendor/opengym/catalogue/media/0001.gif' },
      { ...APPROVED, source: 'licensed_third_party', attribution: null },
    ]) {
      assert.throws(() => createInventoryMediaProvider({ schema_version: 1, entries: [APPROVED, { ...bad, id: 'other' }] }, toCdn), MediaBoundaryError);
    }
  });

  test('media URLs must be plain https and never point at openGym / Gym visual hosts', () => {
    for (const url of [
      'http://media.gymplus.invalid/a.mp4',
      'https://gymvisual.com/a.gif',
      'https://raw.githubusercontent.com/DuarteSantos8/openGym/main/catalogue/media/1.gif',
      'https://cdn.example.invalid/catalogue/media/1.gif',
      'https://user:pw@media.gymplus.invalid/a.mp4',
      'not a url',
    ]) {
      assert.throws(() => assertApprovedMediaUrl(url), MediaBoundaryError, url);
    }
    assert.doesNotThrow(() => assertApprovedMediaUrl('https://media.gymplus.invalid/squat.mp4'));
    // A provider that tries to slip a forbidden URL through is stopped at the point of use.
    const rogue = { resolve: () => ({ kind: 'approved' as const, asset_id: 'x', url: 'https://gymvisual.com/x.gif', license: 'x', attribution: null }) };
    assert.throws(() => mediaFor(rogue, 'opengym:x'), MediaBoundaryError);
    assert.throws(() => createInventoryMediaProvider({ schema_version: 1, entries: [APPROVED] }, () => 'https://gymvisual.com/x.gif'), MediaBoundaryError);
  });
});

describe('repository boundary', () => {
  const files = (dir: string): string[] =>
    readdirSync(dir).flatMap((name) => {
      if (['node_modules', '.git'].includes(name)) return [];
      const full = join(dir, name);
      return statSync(full).isDirectory() ? files(full) : [relative(root, full)];
    });

  test('no exercise media files (or any image/video) are committed', () => {
    const media = files(root).filter((f) => /\.(gif|png|jpe?g|webp|avif|mp4|webm|mov|svg)$/i.test(f));
    assert.deepEqual(media, []);
  });

  test('no openGym (AGPL) source is vendored into the proprietary core', () => {
    for (const f of files(root).filter((f) => /^(src|scripts|supabase)\//.test(f))) {
      const text = readFileSync(join(root, f), 'utf8');
      assert.doesNotMatch(text, /GNU Affero General Public License|SPDX-License-Identifier:\s*AGPL/i, `${f} looks like AGPL source`);
      assert.doesNotMatch(text, /from ['"](?!\.)[^'"]*opengym[^'"]*['"]|require\(['"](?!\.)[^'"]*opengym/i, `${f} imports an openGym package`);
    }
  });

  test('the code-level pin equals docs/licensing/opengym.pin.json', () => {
    const pin = JSON.parse(readFileSync(join(root, 'docs/licensing/opengym.pin.json'), 'utf8'));
    assert.deepEqual(OPENGYM_PIN, { repository: pin.repository, tag: pin.tag, commit: pin.commit, license: pin.license });
    assert.deepEqual(OPENGYM_FORK, { repository: pin.fork.repository, published_commit: pin.fork.published_commit, license: pin.fork.license });
  });

  test('the published fork is recorded in the notices and the boundary doc', () => {
    for (const doc of ['THIRD_PARTY_NOTICES.md', 'docs/licensing/OPENGYM_BOUNDARY.md', 'docs/adr/0003-w3-workouts-media-offline-sync.md']) {
      const text = readFileSync(join(root, doc), 'utf8');
      assert.ok(text.includes(OPENGYM_FORK.repository), `${doc} must name ${OPENGYM_FORK.repository}`);
      assert.doesNotMatch(text, /<public fork URL>/, `${doc} still has a placeholder`);
    }
  });
});
