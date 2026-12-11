# P1 — Lead discovery, normalization and scoring (issue #6)

- Status: implemented behind an internal, server-only boundary; **not for production use until the
  policy-sensitive assumptions below are signed off by the owner**.
- Date: 2026-12-11

## Release status: non-blocking

P1 is an **independent internal sales-acquisition track**. It is **non-blocking** for the
thin member pilot and for W2–W5:

- No W1–W5 code, table, policy or test depends on the `sales` schema or on `src/*/leads/**`.
- The member pilot needs no Places API key: `GOOGLE_PLACES_API_KEY` is loaded only by
  `src/server/leads/places-env.ts`, never by `loadServerEnv()`.
- The migration `supabase/migrations/20261211010000_p1_sales_leads.sql` only creates objects in
  schema `sales`. It can be deferred or rolled back (`drop schema sales cascade`) without touching
  member data. W1 behaviour is unchanged; the single shared contract is read-only reuse of
  W1's `private.redact_jsonb` / `private.redact_text` for lead audit metadata.

## What it does

```
PlacesSource.search()          official Places API (New) Text Search, or committed fixtures in tests
  -> sanitizePlace()           allow-list fields; drop reviews/photos/ratings/summaries/coordinates
  -> normalizePlace()          NFKC text, name key, Uganda E.164 phone, http(s) website, locality/country
  -> scoreLead()               explainable 0–100 score (version p1-v1)
  -> ingestPlaces()            idempotent upsert keyed by (source, place_id); opt-outs honoured
  -> human review              pending_review -> approved | rejected | do_not_contact (people only)
```

Nothing is sent to anyone. There is no outreach code, queue, template, state or column.

### Data model (schema `sales`, service_role only)

| Table | Holds | Retention |
| --- | --- | --- |
| `leads` | `source`, `place_id`, `source_url` (built from `place_id`), `score`, `score_version`, `score_inputs`, `review_status`/`reviewed_by`/`reviewed_at`/`review_note`, first/last run ids, `first_seen_at`, `last_seen_at`, `created_at`, `updated_at` | until rejected/deleted (place IDs may be stored indefinitely) |
| `lead_place_cache` | normalized display name + name key, formatted address, locality, country code, primary type, business status, Uganda phone (E.164 + kind), website, content hash, `fetched_at`, `expires_at` | **≤ 30 days** after fetch (DB check), purged by `sales.purge_expired_place_cache()` |
| `lead_suppressions` | `place_id` + reason (`opt_out`, `deletion_request`, `do_not_contact`) + operator ref | indefinitely (needed to honour the opt-out) |
| `lead_ingestion_runs` | query text, region, counts (incl. names of dropped fields), start/finish | operational |
| `lead_events` | append-only audit: actor type/ref, action, lead/place/run id, result, redacted metadata, `occurred_at` | append-only |

The schema is not exposed by PostgREST, `anon`/`authenticated` have no `USAGE` on it, RLS is enabled
with no policies, and no foreign key links `sales` to any `public` (gym/member) table.

### Idempotency

`(source, place_id)` is unique. A rerun of the same data inserts nothing, keeps ids, scores, review
state, `created_at`/`updated_at` and content hash, and writes no `lead.created`/`lead.updated`
events; only `last_seen_at`, `last_ingestion_run_id` and the cache's `fetched_at`/`expires_at`
move (the content was genuinely re-fetched). Duplicates inside one batch are collapsed (first wins).
Changed source data updates the same lead and audits only changed column names and score from→to.

### Explainable score (`p1-v1`)

| Factor | Max | Points |
| --- | --- | --- |
| `category` | 30 | `gym`/`fitness_center` 30; adjacent (yoga studio, sports club/complex, pool…) 15 |
| `operational` | 20 | `OPERATIONAL` 20; `CLOSED_TEMPORARILY` 5 |
| `reachable_phone` | 20 | a valid Uganda number (mobile or landline) |
| `website` | 10 | http(s) website present |
| `in_country` | 10 | country `UG` |
| `in_catchment` | 10 | Greater Kampala locality (Kampala, Wakiso, Entebbe, Mukono, Kira, Nansana, Makindye Ssabagabo) |

`CLOSED_PERMANENTLY` forces score 0 with `disqualified = closed_permanently`. `score_inputs` stores
each factor's `matched`/`points`/`max` and a category label — never raw names, phones or URLs.
Ratings and review counts are deliberately **not** inputs (they are not stored).

### Human review

Explicit enum `sales.lead_review_status`: `pending_review` (every new lead) → `approved` |
`rejected` | `do_not_contact`; `approved` → `pending_review` | `rejected` | `do_not_contact`;
`rejected` → `pending_review` | `do_not_contact`; `do_not_contact` is terminal and adds a
suppression. Changes require a named operator (`reviewed_by`), are timestamped by the database and
audited as `lead.review_changed`. Ingestion never changes review state. Review state is sales data
only; it grants nothing in the gym/member authorization model and reviewers are not gym members.

## Google Places policy assumptions

Source: Places API policies,
<https://developers.google.com/maps/documentation/places/web-service/policies>, and the Google Maps
Platform Terms / Service Specific Terms (§3.2.3 caching, scraping and derived-content restrictions).

- **Official API only.** Records come from Places API (New) Text Search
  (`POST https://places.googleapis.com/v1/places:searchText`) with an explicit field mask. No
  scraping of Google Maps pages, reviews or photos.
- **place_id** is exempt from the caching restriction and is the only Places value stored
  indefinitely (`leads.place_id`, `lead_suppressions.place_id`).
- **Source URL** is built from `place_id` (`https://www.google.com/maps/place/?q=place_id:…`); the
  API's `googleMapsUri` is not stored.
- **Coordinates** (lat/lng) are not requested or stored at all, although Places permits up to 30
  days.
- **Reviews, photos, ratings, rating counts, editorial/generative/review summaries, opening hours,
  price level** are not requested (field mask) and are dropped by name if a source returns them.
  Only their field *names* and counts appear in run metadata.
- **Other Places content** (name, address, phone, website, status, type) is kept only in
  `lead_place_cache`, with a database-enforced expiry of at most **30 days** after fetch, and is
  deleted by `sales.purge_expired_place_cache()` (schedule it daily, e.g. `pg_cron` or the server
  job runner). After purge, the reviewer re-fetches details by `place_id`; a rerun repopulates.
- **Attribution.** Any internal screen that shows cached Places content must show Google Maps
  attribution per the policy page (and the content must not be shown on a non-Google map).
- **Key handling.** `GOOGLE_PLACES_API_KEY` is server-only, wrapped in `SecretValue`, sent only in
  the `X-Goog-Api-Key` header, never logged or put in errors, and refused if a `NEXT_PUBLIC_*`
  variable carries it. Restrict the key to the Places API and the server's egress IPs.

## Consent, opt-out and deletion

- **Consent / lawful basis.** Listings are business listings, but a sole trader's phone number is
  personal data under Uganda's **Data Protection and Privacy Act, 2019**. P1 only stores and scores;
  any contact is a separate, manual, human decision that must state who we are, why we are
  contacting them and how to opt out. Bulk/automated messaging (WhatsApp, SMS, email) is out of
  scope and must not be added to this track.
- **No outreach.** There is no messaging code or outreach state; `approved` only means a human
  judged the lead worth a manual follow-up outside this system.
- **Opt-out.** `deleteLeadByPlaceId(..., reason: 'opt_out')` (or review status `do_not_contact`)
  writes a `place_id` suppression; every ingestion checks suppressions before writing, so reruns
  never re-create the lead.
- **Deletion.** `deleteLeadByPlaceId(..., reason: 'deletion_request')` deletes the lead and its
  cached content (cascade) and keeps only the `place_id` suppression and audit events (which hold
  no contact data). Repeating the request is harmless.
- **Retention.** Durable rows hold no contact data; cached content is purged at ≤ 30 days; rejected
  leads may be deleted with the same function.

## Policy-sensitive assumptions (need owner/legal sign-off before production)

1. **Storing normalized name/address/phone/website for up to 30 days.** Google's policy permits
   indefinite storage only of `place_id` (and lat/lng for 30 days); it otherwise prohibits copying
   and saving business names, addresses and similar content. The 30-day cache is a **working
   assumption** to support human review and must be confirmed against the current Service Specific
   Terms (or replaced by fetching Place Details on demand at review time, with no cache) before the
   pipeline runs against the live API.
2. **Derived score inputs** (category, status bucket, phone kind, presence of a website, locality
   bucket) are kept with the durable lead after the cache is purged. This assumes such coarse
   labels are not "content created from Google Maps Content"; if that is not accepted, drop
   `score_inputs` details on purge and keep only score + version.
3. **Suppression by `place_id` only.** Opt-outs are not matched by phone number (to avoid storing a
   phone hash indefinitely). A business reachable under several place IDs needs one suppression per
   place ID.
4. **Lawful basis for manual B2B contact** of businesses whose public listing includes a personal
   phone number is assumed to be legitimate interest under the DPPA 2019, subject to opt-out; this
   needs confirmation, and registration with the Personal Data Protection Office if required.
5. **Fixture data** in `tests/fixtures/leads/` is synthetic; no real business data is committed.

## Operating it (server-side only)

```ts
import { withCaller } from './src/server/db-context.ts';
import { loadPlacesApiKey } from './src/server/leads/places-env.ts';
import { GooglePlacesTextSearchSource } from './src/server/leads/places-source.ts';
import { runLeadIngestion } from './src/server/leads/pipeline.ts';

const source = new GooglePlacesTextSearchSource(loadPlacesApiKey());
await withCaller(client, { kind: 'service' }, (c) =>
  runLeadIngestion(c, source, { textQuery: 'gyms in Kampala', regionCode: 'UG', maxPages: 3 }));
```

Review/opt-out/retention: `setLeadReview`, `deleteLeadByPlaceId`, `purgeExpiredPlaceCache` in
`src/server/leads/review.ts`.

## Tests

- `tests/unit/leads-normalize.test.ts` — phone normalization, sanitizing, normalization, scoring, review machine.
- `tests/unit/leads-places-adapter.test.ts` — Places adapter with a stub fetch (field mask, header-only key, paging, no key leaks).
- `tests/unit/leads-boundaries.test.ts` — no outreach code, no W1 coupling, documentation.
- `tests/db/leads-pipeline.test.ts` — idempotent reruns, stored shape, no prohibited content,
  review transitions, schema isolation, retention purge, opt-out/deletion, append-only audit.
