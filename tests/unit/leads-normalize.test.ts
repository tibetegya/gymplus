// P1 leads (issue #6): normalization, Uganda phone handling, prohibited-field
// stripping and explainable scoring. Pure functions, no network, no database.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { describe, test } from 'node:test';
import { nameKey, normalizePlace, normalizeWebsite, type NormalizedPlace } from '../../src/domain/leads/normalize.ts';
import { normalizeUgandaPhone } from '../../src/domain/leads/phone.ts';
import { PLACE_FIELD_MASK, PROHIBITED_PLACE_FIELDS, placeSourceUrl, sanitizePlace } from '../../src/domain/leads/places.ts';
import { canTransitionReview, LEAD_REVIEW_STATUSES } from '../../src/domain/leads/review.ts';
import { scoreLead, SCORE_VERSION } from '../../src/domain/leads/score.ts';

const fixture = JSON.parse(
  readFileSync(new URL('../fixtures/leads/places-text-search-kampala.json', import.meta.url), 'utf8'),
) as { places: unknown[] };

function normalized(index: number): NormalizedPlace {
  const s = sanitizePlace(fixture.places[index]);
  assert.ok(s);
  const n = normalizePlace(s.place);
  assert.ok(n.ok);
  return n.value;
}

describe('Uganda phone normalization', () => {
  const ok: [string, string, 'mobile' | 'landline'][] = [
    ['+256 772 000101', '+256772000101', 'mobile'],
    ['256772000101', '+256772000101', 'mobile'],
    ['00256-772-000101', '+256772000101', 'mobile'],
    ['0772 000101', '+256772000101', 'mobile'],
    ['0772.000.101', '+256772000101', 'mobile'],
    ['772000101', '+256772000101', 'mobile'],
    ['+256 (0) 772 000101', '+256772000101', 'mobile'],
    ['(0414) 000-202', '+256414000202', 'landline'],
    ['+256 39 2000303', '+256392000303', 'landline'],
  ];
  for (const [input, e164, kind] of ok) {
    test(`${JSON.stringify(input)} -> ${e164}`, () => {
      assert.deepEqual(normalizeUgandaPhone(input), { ok: true, e164, kind });
    });
  }

  const bad: [string | null, string][] = [
    [null, 'empty'],
    ['   ', 'empty'],
    ['+254 700 000505', 'not_uganda'],
    ['0772 0001', 'invalid_length'],
    ['0972 000101', 'invalid_prefix'],
    ['call 0772000101', 'invalid_characters'],
  ];
  for (const [input, reason] of bad) {
    test(`${JSON.stringify(input)} is rejected as ${reason}`, () => {
      assert.deepEqual(normalizeUgandaPhone(input), { ok: false, reason });
    });
  }
});

describe('Places record sanitizing (no prohibited third-party content)', () => {
  test('field mask requests only allow-listed fields', () => {
    for (const field of PROHIBITED_PLACE_FIELDS) {
      assert.ok(!PLACE_FIELD_MASK.split(',').includes(`places.${field}`), `${field} must not be requested`);
    }
    assert.match(PLACE_FIELD_MASK, /places\.id/);
    assert.match(PLACE_FIELD_MASK, /nextPageToken/);
  });

  test('reviews, photos, ratings, summaries, coordinates and maps URI are dropped by name', () => {
    const s = sanitizePlace(fixture.places[0]);
    assert.ok(s);
    assert.deepEqual(s.droppedFields, [
      'editorialSummary', 'googleMapsUri', 'location', 'photos', 'rating', 'reviews', 'userRatingCount',
    ]);
    const kept = JSON.stringify(s.place);
    for (const needle of ['FIXTURE-REVIEW', 'FIXTURE-REVIEWER', 'FIXTURE-PHOTO', 'FIXTURE-EDITORIAL', 'cid=', '0.3136']) {
      assert.ok(!kept.includes(needle), `sanitized record still contains ${needle}`);
    }
  });

  test('records without a string id are rejected', () => {
    assert.equal(sanitizePlace(fixture.places[7]), null);
    assert.equal(sanitizePlace(null), null);
    assert.equal(sanitizePlace('ChIJ...'), null);
  });

  test('source URL is derived from place_id only', () => {
    assert.equal(placeSourceUrl('ChIJFixtureGym0000000001'), 'https://www.google.com/maps/place/?q=place_id:ChIJFixtureGym0000000001');
  });
});

describe('normalization', () => {
  test('minimal business/contact fields are normalized deterministically', () => {
    assert.deepEqual(normalized(0), {
      placeId: 'ChIJFixtureGym0000000001',
      sourceUrl: 'https://www.google.com/maps/place/?q=place_id:ChIJFixtureGym0000000001',
      displayName: 'Fixture Fitness Kampala',
      nameKey: 'fixture fitness kampala',
      formattedAddress: 'Plot 1 Fixture Road, Kampala, Uganda',
      locality: 'Kampala',
      countryCode: 'UG',
      primaryType: 'gym',
      types: ['establishment', 'gym', 'health', 'point_of_interest'],
      businessStatus: 'OPERATIONAL',
      phoneE164: '+256772000101',
      phoneKind: 'mobile',
      phoneIssue: null,
      websiteUrl: 'https://fixture-fitness.example',
    });
  });

  test('whitespace, accents and ampersands are normalized; national landline is converted', () => {
    const n = normalized(1);
    assert.equal(n.displayName, 'Ñtinda Strength & Conditioning');
    assert.equal(n.nameKey, 'ntinda strength and conditioning');
    assert.equal(n.phoneE164, '+256414000202');
    assert.equal(n.phoneKind, 'landline');
  });

  test('a foreign phone number is not kept; only the reason is recorded', () => {
    const n = normalized(4);
    assert.equal(n.phoneE164, null);
    assert.equal(n.phoneIssue, 'not_uganda');
    assert.equal(n.countryCode, 'KE');
  });

  test('records without a display name are rejected', () => {
    const s = sanitizePlace(fixture.places[6]);
    assert.ok(s);
    assert.deepEqual(normalizePlace(s.place), { ok: false, placeId: 'ChIJFixtureNoName000007', reason: 'missing_name' });
  });

  test('website normalization keeps http(s) origin + path only', () => {
    assert.equal(normalizeWebsite('https://user:pw@Example.COM/path/?a=1#x'), 'https://example.com/path');
    assert.equal(normalizeWebsite('javascript:alert(1)'), null);
    assert.equal(normalizeWebsite('not a url'), null);
    assert.equal(nameKey('Café  Fit & Co.'), 'cafe fit and co');
  });
});

describe('explainable scoring', () => {
  test('every point is attributable to a named factor', () => {
    for (const i of [0, 1, 2, 4]) {
      const s = scoreLead(normalized(i));
      assert.equal(s.version, SCORE_VERSION);
      assert.equal(s.score, s.factors.reduce((sum, f) => sum + f.points, 0));
      assert.equal(s.factors.reduce((sum, f) => sum + f.max, 0), 100);
      for (const f of s.factors) {
        assert.ok(f.points >= 0 && f.points <= f.max);
        assert.equal(f.matched, f.points > 0);
      }
    }
  });

  test('fixture leads score as documented', () => {
    assert.deepEqual([0, 1, 2, 3, 4].map((i) => scoreLead(normalized(i)).score), [100, 90, 40, 0, 50]);
    const s = scoreLead(normalized(1));
    assert.deepEqual(
      s.factors.map((f) => [f.key, f.points, f.detail]),
      [
        ['category', 30, 'core_fitness'],
        ['operational', 20, 'operational'],
        ['reachable_phone', 20, 'landline'],
        ['website', 0, 'none'],
        ['in_country', 10, 'ug'],
        ['in_catchment', 10, 'greater_kampala'],
      ],
    );
  });

  test('permanently closed places are disqualified with the reason recorded', () => {
    const s = scoreLead(normalized(3));
    assert.equal(s.score, 0);
    assert.equal(s.disqualified, 'closed_permanently');
    assert.ok(s.factors.some((f) => f.points > 0), 'factors still explain what matched');
  });

  test('score inputs never carry raw Places content', () => {
    const p = normalized(0);
    const json = JSON.stringify(scoreLead(p));
    for (const value of [p.displayName, p.phoneE164!, p.websiteUrl!, p.formattedAddress!]) {
      assert.ok(!json.includes(value), `score inputs leak ${value}`);
    }
  });

  test('scoring is deterministic', () => {
    assert.deepEqual(scoreLead(normalized(0)), scoreLead(normalized(0)));
  });
});

describe('human review state machine', () => {
  test('no outreach/contacted state exists; do_not_contact is terminal', () => {
    assert.deepEqual([...LEAD_REVIEW_STATUSES], ['pending_review', 'approved', 'rejected', 'do_not_contact']);
    for (const s of LEAD_REVIEW_STATUSES) assert.equal(canTransitionReview('do_not_contact', s), false);
    assert.equal(canTransitionReview('pending_review', 'approved'), true);
    assert.equal(canTransitionReview('rejected', 'approved'), false);
  });
});
