// SERVER-ONLY. Source adapters for P1 lead discovery.
//
// PlacesSource is the only way records enter the pipeline. Production uses
// GooglePlacesTextSearchSource (official Places API (New) Text Search);
// tests and local runs use StaticPlacesSource with committed fixtures, so no
// test needs credentials or network access.
import { PLACE_FIELD_MASK } from '../../domain/leads/places.ts';
import type { SecretValue } from '../env.ts';
import { isPlacesLiveAuthorization, PlacesLiveGateError, type PlacesLiveAuthorization } from './live-gate.ts';

export interface PlacesQuery {
  /** e.g. "gyms in Kampala". Stored on the ingestion run for provenance. */
  textQuery: string;
  regionCode?: string;
  /** Upper bound on pages fetched (20 results per page). */
  maxPages?: number;
}

export interface PlacesSource {
  readonly name: 'google_places';
  /** True when records come from the live API (subject to the live gate and purge precondition). */
  readonly live: boolean;
  /** Raw API `places[]` items. The pipeline sanitizes them before use. */
  search(query: PlacesQuery): Promise<unknown[]>;
}

/** Returns committed fixture records; never touches the network. */
export class StaticPlacesSource implements PlacesSource {
  readonly name = 'google_places' as const;
  readonly live = false;
  readonly #records: readonly unknown[];
  constructor(records: readonly unknown[]) {
    this.#records = records;
  }
  async search(): Promise<unknown[]> {
    return structuredClone([...this.#records]);
  }
}

export class PlacesApiError extends Error {
  readonly status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

export type FetchLike = (url: string, init: { method: string; headers: Record<string, string>; body: string }) => Promise<{
  ok: boolean;
  status: number;
  json(): Promise<unknown>;
}>;

export const PLACES_TEXT_SEARCH_URL = 'https://places.googleapis.com/v1/places:searchText';

/**
 * Official Places API (New) Text Search adapter. It can only be constructed
 * with a PlacesLiveAuthorization from live-gate.ts (owner/legal sign-off +
 * matching deployment reference); an API key alone is not accepted. The key
 * travels only in the X-Goog-Api-Key header (never the URL), is held as a
 * SecretValue, and is never included in errors. The field mask excludes
 * reviews/photos/ratings.
 */
export class GooglePlacesTextSearchSource implements PlacesSource {
  readonly name = 'google_places' as const;
  readonly live = true;
  readonly signoffReference: string;
  readonly #apiKey: SecretValue;
  readonly #fetch: FetchLike;

  constructor(authorization: PlacesLiveAuthorization, fetchImpl: FetchLike = globalThis.fetch as unknown as FetchLike) {
    if (!isPlacesLiveAuthorization(authorization)) {
      throw new PlacesLiveGateError(['GooglePlacesTextSearchSource requires an authorization from authorizeLivePlaces()']);
    }
    this.signoffReference = authorization.reference;
    this.#apiKey = authorization.apiKey;
    this.#fetch = fetchImpl;
  }

  async search(query: PlacesQuery): Promise<unknown[]> {
    const maxPages = Math.min(Math.max(query.maxPages ?? 3, 1), 10);
    const results: unknown[] = [];
    let pageToken: string | undefined;
    for (let page = 0; page < maxPages; page += 1) {
      const body: Record<string, unknown> = { textQuery: query.textQuery, pageSize: 20 };
      if (query.regionCode) body.regionCode = query.regionCode;
      if (pageToken) body.pageToken = pageToken;
      const response = await this.#fetch(PLACES_TEXT_SEARCH_URL, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Goog-Api-Key': this.#apiKey.reveal(),
          'X-Goog-FieldMask': PLACE_FIELD_MASK,
        },
        body: JSON.stringify(body),
      });
      if (!response.ok) throw new PlacesApiError(response.status, `Places Text Search failed with HTTP ${response.status}`);
      const json = (await response.json()) as { places?: unknown; nextPageToken?: unknown };
      if (Array.isArray(json.places)) results.push(...json.places);
      pageToken = typeof json.nextPageToken === 'string' && json.nextPageToken ? json.nextPageToken : undefined;
      if (!pageToken) break;
    }
    return results;
  }
}
