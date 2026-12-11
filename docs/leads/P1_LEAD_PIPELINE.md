# P1 — Lead discovery, normalization and scoring (issue #6)

- Status: implemented behind an internal, server-only boundary. **Live Google Places ingestion is
  disabled in code** until the owner/legal sign-off described in
  [Live-use sign-off](#live-use-sign-off) is committed and the deployment references it. Until then
  the only usable source is local fixtures (safe mode).
- Date: 2026-12-11

## Release status: non-blocking

P1 is an **independent internal sales-acquisition track**. It is **non-blocking** for the
thin member pilot and for W2–W5:

- No W1–W5 code, table, policy or test depends on the `sales` schema or on `src/*/leads/**`.
- The member pilot needs no Places configuration: `GOOGLE_PLACES_API_KEY` and
  `P1_PLACES_LIVE_SIGNOFF` are read only by `src/server/leads/live-gate.ts`, never by
  `loadServerEnv()`.
- The migration `supabase/migrations/20261211010000_p1_sales_leads.sql` only creates objects in
  schema `sales`. It can be deferred or rolled back (`drop schema sales cascade`, plus
  `select cron.unschedule('p1-purge-lead-place-cache')` if scheduled) without touching member data.
  W1 behaviour is unchanged; the single shared contract is read-only reuse of W1's
  `private.redact_jsonb` / `private.redact_text` for lead audit metadata.

## What it does

```
PlacesSource.search()          fixtures (default) or the official Places API (New) Text Search (gated)
  -> purge expired cache       sales.purge_expired_place_cache() at the start of every run
  -> sanitizePlace()           allow-list fields; drop reviews/photos/ratings/summaries/coordinates
  -> normalizePlace()          NFKC text, name key, Uganda E.164 phone, http(s) website, locality/country
  -> scoreLead()               explainable 0–100 score (version p1-v1)
  -> upsert                    idempotent on (source, place_id); opt-outs honoured
  -> human review              pending_review -> approved | rejected | do_not_contact (active operators only)
```

Nothing is sent to anyone. There is no outreach code, queue, template, state or column.

### Data model (schema `sales`, service_role only)

| Table | Holds | Retention |
| --- | --- | --- |
| `leads` | `source`, `place_id`, `source_url` (built from `place_id`), `score`, `score_version`, `score_inputs`, `review_status`/`reviewed_by`/`reviewed_at`, `review_reason` (fixed code), first/last run ids, `first_seen_at`, `last_seen_at`, `created_at`, `updated_at` | until deleted (place IDs may be stored indefinitely); **no free text, no contact data** |
| `lead_place_cache` | normalized display name + name key, formatted address, locality, country code, primary type, business status, Uganda phone (E.164 + kind), website, content hash, `fetched_at`, `expires_at` | **deleted ≤ 30 days after fetch** (see [Retention](#retention-is-executed)) |
| `lead_suppressions` | `place_id` + reason (`opt_out`, `deletion_request`, `do_not_contact`) + operator ref | indefinitely (needed to honour the opt-out) |
| `operators` | allow-list of sales operator references (`active`, `deactivated_at`) | owner-managed |
| `lead_ingestion_runs` | `live` flag, query text, region, status, counts (incl. names of dropped fields, expired rows purged), `failure` (class / HTTP status / SQLSTATE only), start/finish | operational |
| `lead_events` | append-only audit: actor type/ref, action, lead/place/run id, result, redacted metadata, `occurred_at` | append-only |

The schema is not exposed by PostgREST, `anon`/`authenticated` have no `USAGE` on it, RLS is enabled
with no policies, and no foreign key links `sales` to any `public` (gym/member) table.

### Idempotency

`(source, place_id)` is unique. A rerun of the same data inserts nothing, keeps ids, scores, review
state, `created_at`/`updated_at` and content hash, and writes no `lead.created`/`lead.updated`
events; only `last_seen_at`, `last_ingestion_run_id` and the cache's `fetched_at`/`expires_at`
move (the content was genuinely re-fetched). Duplicates inside one batch are collapsed (first wins).
Changed source data updates the same lead and audits only changed column names and score from→to.

### Failed runs

The run row is written first and the work runs under a savepoint. On any error (Places HTTP error,
database error, unexpected exception) the work is rolled back, the run is marked `failed` with
`failure = {error: places_api|database|unexpected, http_status?, sqlstate?}` and a
`lead_ingestion.failed` event is recorded. Error messages are never stored, so a key or response
body cannot leak into the database. Invalid options (`cacheTtlDays` outside 1–30, a `now` in the
future, or a `now` so old that rows would already be expired) are rejected before anything is
written.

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

### Human review and the operator trust boundary

Explicit enum `sales.lead_review_status`: `pending_review` (every new lead) → `approved` |
`rejected` | `do_not_contact`; `approved` → `pending_review` | `rejected` | `do_not_contact`;
`rejected` → `pending_review` | `do_not_contact`; `do_not_contact` is terminal and adds a
suppression. Ingestion never changes review state. Review state is sales data only; it grants
nothing in the gym/member authorization model and operators are not gym members.

- **Who may review.** `reviewed_by` / `recorded_by` must be an **active** row in `sales.operators`.
  Only the database owner can add or deactivate operators (`service_role` has SELECT only), so a
  job holding the service key cannot mint a reviewer identity:
  `insert into sales.operators (operator_ref) values ('ops:<handle>');` /
  `update sales.operators set active = false, deactivated_at = now() where operator_ref = …;`
- **Who writes audit.** `service_role` cannot insert into `lead_events`. Operator events come only
  from triggers and SECURITY DEFINER functions (`sales.request_lead_deletion`), and
  `sales.record_ingestion_event` accepts only `lead_ingestion.*` actions with a service actor.
- **Remaining assumption.** A `service_role` caller can still act *as* an existing active operator.
  The server route that calls `setLeadReview` / `deleteLeadByPlaceId` must authenticate the human
  and pass only their own operator reference (to be built with the review UI; not part of P1).
- **No free text.** Reviews record a fixed `review_reason` code (`good_fit`, `needs_more_info`,
  `not_a_gym`, `closed`, `duplicate`, `out_of_area`, `requested_no_contact`, `other`). Notes that
  could contain names or phone numbers are not stored anywhere durable.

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
- **Coordinates** (lat/lng) are not requested or stored at all.
- **Reviews, photos, ratings, rating counts, editorial/generative/review summaries, opening hours,
  price level** are not requested (field mask) and are dropped by name if a source returns them.
  Only their field *names* and counts appear in run metadata.
- **Other Places content** (name, address, phone, website, status, type) is kept only in
  `lead_place_cache` for at most **30 days** (see below), and only once live use is signed off.
- **Attribution.** Any internal screen that shows cached Places content must show Google Maps
  attribution per the policy page (and the content must not be shown on a non-Google map).
- **Key handling.** `GOOGLE_PLACES_API_KEY` is server-only, wrapped in `SecretValue`, sent only in
  the `X-Goog-Api-Key` header, never logged, stored or put in errors, and refused if a
  `NEXT_PUBLIC_*PLACES*` variable exists. Restrict the key to the Places API and the server's egress
  IPs.

## Retention is executed

The 30-day limit is enforced by deleting rows, not only by the `expires_at ≤ fetched_at + 30 days`
check:

1. **Every ingestion run** calls `sales.purge_expired_place_cache()` before fetching
   (`counts.purged_expired` on the run).
2. **Daily pg_cron job** `p1-purge-lead-place-cache` (`17 3 * * *`,
   `select sales.purge_expired_place_cache()`). The migration calls
   `sales.schedule_cache_purge()`, which schedules the job when pg_cron is installed and is a no-op
   otherwise. On Supabase: enable the `pg_cron` extension, then (if the migration ran first) run
   `select sales.schedule_cache_purge();` once as the database owner. Verify with
   `select sales.cache_purge_scheduled();`.
3. **Live ingestion refuses to start** (`PlacesLiveGateError`) unless
   `sales.cache_purge_scheduled()` is true, so live Places content can never be cached without the
   daily purge in place.
4. **On demand / non-pg_cron hosts:** `LEADS_DATABASE_URL=postgres://… npm run leads:purge`
   (`scripts/purge-lead-cache.ts`; runs as `service_role`, prints only the count, exit code 1 on
   failure). Suitable for host cron, a CI schedule or a deploy hook.

## Consent, opt-out and deletion

- **Consent / lawful basis.** Listings are business listings, but a sole trader's phone number is
  personal data under Uganda's **Data Protection and Privacy Act, 2019**. P1 only stores and scores;
  any contact is a separate, manual, human decision that must state who we are, why we are
  contacting them and how to opt out. Bulk/automated messaging (WhatsApp, SMS, email) is out of
  scope and must not be added to this track.
- **No outreach.** There is no messaging code or outreach state; `approved` only means a human
  judged the lead worth a manual follow-up outside this system.
- **Opt-out.** `deleteLeadByPlaceId(..., reason: 'opt_out')` (→ `sales.request_lead_deletion`) or
  review status `do_not_contact` writes a `place_id` suppression; every ingestion checks
  suppressions before writing, so reruns never re-create the lead.
- **Deletion.** `deleteLeadByPlaceId(..., reason: 'deletion_request')` deletes the lead and its
  cached content (cascade) and keeps only the `place_id` suppression and audit events (which hold
  no contact data). Repeating the request is harmless. `service_role` cannot delete leads directly.
- **Retention.** Durable rows hold no contact data or free text; cached content is deleted at
  ≤ 30 days.

## Live-use sign-off

Live ingestion (`GooglePlacesTextSearchSource`) can only be constructed with an authorization from
`loadLivePlacesAuthorization()` (`src/server/leads/live-gate.ts`). Setting an API key is **not**
approval. The gate passes only when **all** of these hold:

1. `docs/leads/places-live-signoff.json` (committed, changed only by a reviewed PR) has
   `status: "approved"`, a `reference`, `approved_by`, `approved_on` (not in the future) and an
   `expires_on` still in the future;
2. every precondition in `covers` is `true`;
3. the deployment sets `P1_PLACES_LIVE_SIGNOFF` to that same reference, and
   `GOOGLE_PLACES_API_KEY` is set (and no `NEXT_PUBLIC_*PLACES*` variable exists);
4. at run time, the daily purge job is scheduled (`sales.cache_purge_scheduled()`).

The committed file is currently `status: "pending"`, so live ingestion is refused.

### Operational preconditions the sign-off must cover

| `covers` key | Question for owner/legal |
| --- | --- |
| `places_cache_30_day_retention` | Google's policy permits indefinite storage only of `place_id` (and lat/lng ≤ 30 days) and otherwise prohibits copying and saving business names, addresses and similar content. Is caching normalized name/address/phone/website for ≤ 30 days for human review acceptable — or must review fetch Place Details on demand with no cache? |
| `terms_3_2_3_a_b_no_scraping_no_other_caching` | Confirms no other Places content is stored or exported outside the Services (field mask + allow-list as implemented). |
| `terms_3_2_3_c_derived_content_lead_list_use` | **Maps Platform Terms §3.2.3(c) (no derived content / no creating content based on Google Maps Content).** Is building an internal sales **lead list** (prioritized businesses to contact) from Places results a permitted use at all, independent of cache duration? This is the threshold question for the whole track. |
| `derived_score_inputs_retention` | Coarse derived labels (category bucket, status bucket, phone kind, website present, locality bucket) and the score outlive the cache. Acceptable, or must they be dropped on purge? |
| `uganda_dppa_2019_lawful_basis_and_pdpo_registration` | Lawful basis (assumed legitimate interest with opt-out) for manual B2B contact of businesses whose listing includes a personal phone number, and whether registration with the Personal Data Protection Office is required. |
| `attribution_in_review_ui` | The review screen shows Google Maps attribution for any cached Places content. |
| `pg_cron_purge_job_verified` | The daily purge job is scheduled in the target database (also checked at run time). |

### Other Policy-sensitive assumptions

- **Suppression by `place_id` only.** Opt-outs are not matched by phone number (to avoid storing a
  phone hash indefinitely). A business reachable under several place IDs needs one suppression per
  place ID.
- **Fixture data** in `tests/fixtures/leads/` is synthetic; no real business data is committed.

## Operating it (server-side only)

```ts
import { withCaller } from './src/server/db-context.ts';
import { loadLivePlacesAuthorization } from './src/server/leads/live-gate.ts';
import { GooglePlacesTextSearchSource } from './src/server/leads/places-source.ts';
import { runLeadIngestion } from './src/server/leads/pipeline.ts';

// Throws PlacesLiveGateError until the sign-off is approved and referenced by the deployment.
const source = new GooglePlacesTextSearchSource(loadLivePlacesAuthorization());
const report = await withCaller(client, { kind: 'service' }, (c) =>
  runLeadIngestion(c, source, { textQuery: 'gyms in Kampala', regionCode: 'UG', maxPages: 3 }));
// report.status is 'succeeded' or 'failed'; both are committed and auditable.
```

Review/opt-out/retention: `setLeadReview`, `deleteLeadByPlaceId`, `purgeExpiredPlaceCache` in
`src/server/leads/review.ts`; `npm run leads:purge` for scheduled hosts.

## Tests

- `tests/unit/leads-normalize.test.ts` — phone normalization, sanitizing, normalization, scoring, review machine.
- `tests/unit/leads-places-adapter.test.ts` — live gate (pending sign-off refused even with a key; each
  missing precondition refused; forged authorization refused) and the Places adapter with a stub fetch.
- `tests/unit/leads-boundaries.test.ts` — no outreach code, no W1 coupling, documentation.
- `tests/db/leads-pipeline.test.ts` — idempotent reruns, stored shape, no prohibited content,
  review transitions and operator allow-list, forgery attempts by `service_role`, schema isolation,
  purge execution (run start, `npm run leads:purge`, pg_cron scheduling), live-run purge precondition,
  failed-run recording, opt-out/deletion, append-only audit.
