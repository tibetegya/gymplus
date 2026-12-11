// P1 leads (issue #6): official Places API (New) adapter contract, exercised
// with a stub fetch — no credentials, no network.
import assert from 'node:assert/strict';
import { inspect } from 'node:util';
import { describe, test } from 'node:test';
import { PLACE_FIELD_MASK } from '../../src/domain/leads/places.ts';
import {
  authorizeLivePlaces, isPlacesLiveAuthorization, LIVE_SIGNOFF_PRECONDITIONS, loadLivePlacesAuthorization,
  PlacesLiveGateError, signoffProblems, type PlacesLiveAuthorization, type PlacesLiveSignoff,
} from '../../src/server/leads/live-gate.ts';
import { SecretValue } from '../../src/server/env.ts';
import {
  GooglePlacesTextSearchSource, PLACES_TEXT_SEARCH_URL, PlacesApiError, StaticPlacesSource, type FetchLike,
} from '../../src/server/leads/places-source.ts';

const KEY = 'fixture-places-key-not-real-0001';
const TODAY = '2026-12-11';
const APPROVED: PlacesLiveSignoff = {
  schema_version: 1,
  status: 'approved',
  reference: 'FIXTURE-SIGNOFF-1',
  approved_by: 'fixture-owner',
  approved_on: '2026-12-01',
  expires_on: '2027-06-01',
  covers: Object.fromEntries(LIVE_SIGNOFF_PRECONDITIONS.map((k) => [k, true])),
};
const LIVE_ENV = { GOOGLE_PLACES_API_KEY: KEY, P1_PLACES_LIVE_SIGNOFF: 'FIXTURE-SIGNOFF-1' };
const auth = (): PlacesLiveAuthorization => authorizeLivePlaces(APPROVED, LIVE_ENV, TODAY);

function stub(pages: { status?: number; body: unknown }[]) {
  const calls: { url: string; headers: Record<string, string>; body: Record<string, unknown> }[] = [];
  const fetchImpl: FetchLike = async (url, init) => {
    calls.push({ url, headers: init.headers, body: JSON.parse(init.body) });
    const page = pages[calls.length - 1] ?? { body: {} };
    const status = page.status ?? 200;
    return { ok: status < 400, status, json: async () => page.body };
  };
  return { calls, fetchImpl };
}

describe('GooglePlacesTextSearchSource', () => {
  test('POSTs Text Search with the restricted field mask and the key in a header only', async () => {
    const { calls, fetchImpl } = stub([
      { body: { places: [{ id: 'ChIJFixtureGym0000000001' }], nextPageToken: 'page-2' } },
      { body: { places: [{ id: 'ChIJFixtureGym0000000002' }] } },
    ]);
    const source = new GooglePlacesTextSearchSource(auth(), fetchImpl);
    const out = await source.search({ textQuery: 'gyms in Kampala', regionCode: 'UG', maxPages: 5 });
    assert.equal(out.length, 2);
    assert.equal(calls.length, 2, 'stops when nextPageToken is absent');
    for (const call of calls) {
      assert.equal(call.url, PLACES_TEXT_SEARCH_URL);
      assert.ok(!call.url.includes(KEY));
      assert.equal(call.headers['X-Goog-Api-Key'], KEY);
      assert.equal(call.headers['X-Goog-FieldMask'], PLACE_FIELD_MASK);
      assert.doesNotMatch(call.headers['X-Goog-FieldMask']!, /reviews|photos|rating|location|googleMapsUri/);
      assert.equal(call.body.textQuery, 'gyms in Kampala');
      assert.equal(call.body.regionCode, 'UG');
    }
    assert.equal(calls[1]!.body.pageToken, 'page-2');
  });

  test('respects maxPages', async () => {
    const { calls, fetchImpl } = stub([
      { body: { places: [], nextPageToken: 'a' } },
      { body: { places: [], nextPageToken: 'b' } },
    ]);
    await new GooglePlacesTextSearchSource(auth(), fetchImpl).search({ textQuery: 'gyms', maxPages: 1 });
    assert.equal(calls.length, 1);
  });

  test('HTTP errors never include the API key', async () => {
    const { fetchImpl } = stub([{ status: 403, body: { error: { message: `bad key ${KEY}` } } }]);
    const source = new GooglePlacesTextSearchSource(auth(), fetchImpl);
    await assert.rejects(source.search({ textQuery: 'gyms' }), (error: PlacesApiError) => {
      assert.equal(error.status, 403);
      assert.ok(!error.message.includes(KEY));
      return true;
    });
    assert.ok(!inspect(source).includes(KEY));
    assert.ok(!JSON.stringify(source).includes(KEY));
  });

  test('StaticPlacesSource returns copies of fixtures without network', async () => {
    const records = [{ id: 'ChIJFixtureGym0000000001' }];
    const source = new StaticPlacesSource(records);
    const out = await source.search();
    assert.deepEqual(out, records);
    assert.notEqual(out[0], records[0]);
  });
});

describe('live Places gate (owner/legal sign-off required; an API key alone is not enough)', () => {
  test('the committed sign-off is pending, so live ingestion cannot start even with a key set', () => {
    assert.throws(
      () => loadLivePlacesAuthorization({ ...LIVE_ENV }),
      (e: PlacesLiveGateError) => {
        assert.ok(e instanceof PlacesLiveGateError);
        assert.ok(e.problems.some((p) => p.includes('not "approved"')));
        assert.ok(e.problems.includes('precondition not signed off: terms_3_2_3_c_derived_content_lead_list_use'));
        assert.ok(!e.message.includes(KEY));
        return true;
      },
    );
  });

  test('an approved, unexpired sign-off with a matching deployment reference authorizes', () => {
    assert.deepEqual(signoffProblems(APPROVED, LIVE_ENV, TODAY), []);
    const a = auth();
    assert.ok(isPlacesLiveAuthorization(a));
    assert.equal(a.reference, 'FIXTURE-SIGNOFF-1');
    assert.equal(String(a.apiKey), '[REDACTED]');
    assert.ok(!JSON.stringify(a).includes(KEY));
  });

  const cases: [string, PlacesLiveSignoff, Record<string, string | undefined>, RegExp][] = [
    ['key only', { ...APPROVED, status: 'pending' }, { GOOGLE_PLACES_API_KEY: KEY }, /P1_PLACES_LIVE_SIGNOFF is not set/],
    ['reference mismatch', APPROVED, { ...LIVE_ENV, P1_PLACES_LIVE_SIGNOFF: 'OTHER-REF' }, /does not match/],
    ['missing 3.2.3(c) cover', { ...APPROVED, covers: { ...APPROVED.covers, terms_3_2_3_c_derived_content_lead_list_use: false } }, LIVE_ENV, /terms_3_2_3_c/],
    ['missing purge cover', { ...APPROVED, covers: { ...APPROVED.covers, pg_cron_purge_job_verified: false } }, LIVE_ENV, /pg_cron_purge_job_verified/],
    ['expired sign-off', { ...APPROVED, expires_on: '2026-12-11' }, LIVE_ENV, /expires_on/],
    ['future approval', { ...APPROVED, approved_on: '2027-01-01' }, LIVE_ENV, /approved_on/],
    ['no key', APPROVED, { P1_PLACES_LIVE_SIGNOFF: 'FIXTURE-SIGNOFF-1' }, /GOOGLE_PLACES_API_KEY/],
    ['public variable', APPROVED, { ...LIVE_ENV, NEXT_PUBLIC_GOOGLE_PLACES_API_KEY: KEY }, /client bundle/],
  ];
  for (const [name, signoff, env, problem] of cases) {
    test(`refused: ${name}`, () => {
      assert.throws(() => authorizeLivePlaces(signoff, env, TODAY), problem);
    });
  }

  test('the live adapter cannot be constructed from a key or a forged authorization', () => {
    const forged = Object.freeze({ reference: 'FIXTURE-SIGNOFF-1', apiKey: new SecretValue(KEY) });
    assert.throws(() => new GooglePlacesTextSearchSource(forged), PlacesLiveGateError);
    assert.throws(() => new GooglePlacesTextSearchSource(new SecretValue(KEY) as unknown as PlacesLiveAuthorization), PlacesLiveGateError);
    const live = new GooglePlacesTextSearchSource(auth(), async () => ({ ok: true, status: 200, json: async () => ({}) }));
    assert.equal(live.live, true);
    assert.equal(new StaticPlacesSource([]).live, false);
  });
});
