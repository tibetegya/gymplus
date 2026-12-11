// P1 leads (issue #6): official Places API (New) adapter contract, exercised
// with a stub fetch — no credentials, no network.
import assert from 'node:assert/strict';
import { inspect } from 'node:util';
import { describe, test } from 'node:test';
import { PLACE_FIELD_MASK } from '../../src/domain/leads/places.ts';
import { SecretValue } from '../../src/server/env.ts';
import { loadPlacesApiKey } from '../../src/server/leads/places-env.ts';
import {
  GooglePlacesTextSearchSource, PLACES_TEXT_SEARCH_URL, PlacesApiError, StaticPlacesSource, type FetchLike,
} from '../../src/server/leads/places-source.ts';

const KEY = 'fixture-places-key-not-real-0001';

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
    const source = new GooglePlacesTextSearchSource(new SecretValue(KEY), fetchImpl);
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
    await new GooglePlacesTextSearchSource(new SecretValue(KEY), fetchImpl).search({ textQuery: 'gyms', maxPages: 1 });
    assert.equal(calls.length, 1);
  });

  test('HTTP errors never include the API key', async () => {
    const { fetchImpl } = stub([{ status: 403, body: { error: { message: `bad key ${KEY}` } } }]);
    const source = new GooglePlacesTextSearchSource(new SecretValue(KEY), fetchImpl);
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

describe('Places API key loading', () => {
  test('is server-only, wrapped, and optional for the member pilot', () => {
    const key = loadPlacesApiKey({ GOOGLE_PLACES_API_KEY: KEY });
    assert.equal(key.reveal(), KEY);
    assert.equal(String(key), '[REDACTED]');
    assert.throws(() => loadPlacesApiKey({}), /only needed for the P1 lead pipeline/);
    assert.throws(() => loadPlacesApiKey({ NEXT_PUBLIC_GOOGLE_PLACES_API_KEY: KEY, GOOGLE_PLACES_API_KEY: KEY }), /client bundle/);
  });
});
