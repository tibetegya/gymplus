// SERVER-ONLY. P1 lead ingestion: fetch -> sanitize -> normalize -> score ->
// idempotent upsert into the `sales` schema.
//
// * Idempotent: leads are keyed by (source, place_id). Re-running the same
//   source data creates no rows, keeps ids/scores/review state, leaves
//   updated_at untouched and writes no lead.created/lead.updated events; only
//   last_seen_at / last_ingestion_run_id and the cache expiry move.
// * Never persists prohibited third-party content: records are reduced to the
//   allow-list in src/domain/leads/places.ts before anything else sees them.
// * Never contacts anyone: this module has no messaging capability, and
//   ingestion never changes human review state.
// * Retention is executed, not just declared: every run first deletes expired
//   cache rows (sales.purge_expired_place_cache), and LIVE runs refuse to start
//   unless the daily pg_cron purge job is scheduled.
// * Failures are recorded: the run row is written first, the work runs under a
//   savepoint, and on error the work is rolled back while the run is marked
//   failed with a class/HTTP status/SQLSTATE only (no messages, no secrets).
// * `client` must already run as service_role (see withCaller) inside a
//   transaction; commit it to persist the run (succeeded or failed).
import { createHash } from 'node:crypto';
import type { ClientBase } from 'pg';
import { normalizePlace, type NormalizedPlace } from '../../domain/leads/normalize.ts';
import { sanitizePlace } from '../../domain/leads/places.ts';
import { scoreInputsJson, scoreLead } from '../../domain/leads/score.ts';
import { PlacesLiveGateError } from './live-gate.ts';
import { PlacesApiError, StaticPlacesSource, type PlacesQuery, type PlacesSource } from './places-source.ts';

export const MAX_CACHE_TTL_DAYS = 30;
/** Tolerated clock skew for a caller-supplied fetch time. */
const MAX_FUTURE_SKEW_MS = 5 * 60_000;
const DAY_MS = 86_400_000;

export interface IngestionOptions {
  /** Fetch time used for cache expiry (defaults to now). Must not yield an already-expired row. */
  now?: Date;
  /** Days the normalized Places content may be cached; 1–30, default 30. */
  cacheTtlDays?: number;
}

export interface IngestionFailure {
  error: 'places_api' | 'database' | 'unexpected';
  http_status?: number;
  sqlstate?: string;
}

export interface IngestionReport {
  runId: string;
  status: 'succeeded' | 'failed';
  failure: IngestionFailure | null;
  /** Expired cache rows deleted at the start of this run. */
  purgedExpired: number;
  fetched: number;
  inserted: number;
  updated: number;
  unchanged: number;
  /** Existing lead whose expired cache was re-populated from fresh source data. */
  refreshed: number;
  suppressed: number;
  duplicatesInBatch: number;
  rejected: Record<string, number>;
  /** Count of records per non-allow-listed field that was dropped (names only). */
  droppedFields: Record<string, number>;
}

const SOURCE = 'google_places';

export function contentHash(p: NormalizedPlace): string {
  const canonical = JSON.stringify([
    p.placeId, p.displayName, p.nameKey, p.formattedAddress, p.locality, p.countryCode, p.primaryType,
    p.types, p.businessStatus, p.phoneE164, p.phoneKind, p.websiteUrl,
  ]);
  return createHash('sha256').update(canonical).digest('hex');
}

function bump(map: Record<string, number>, key: string): void {
  map[key] = (map[key] ?? 0) + 1;
}

/** Validates options and returns the cache window. Throws RangeError before anything is written. */
export function cacheWindow(options: IngestionOptions, wallClock: number = Date.now()): { fetchedAt: Date; expiresAt: Date } {
  const ttlDays = options.cacheTtlDays ?? MAX_CACHE_TTL_DAYS;
  if (!Number.isInteger(ttlDays) || ttlDays < 1 || ttlDays > MAX_CACHE_TTL_DAYS) {
    throw new RangeError(`cacheTtlDays must be an integer between 1 and ${MAX_CACHE_TTL_DAYS}`);
  }
  const fetchedAt = options.now ?? new Date(wallClock);
  if (Number.isNaN(fetchedAt.getTime())) throw new RangeError('now must be a valid date');
  if (fetchedAt.getTime() > wallClock + MAX_FUTURE_SKEW_MS) throw new RangeError('now may not be in the future');
  const expiresAt = new Date(fetchedAt.getTime() + ttlDays * DAY_MS);
  if (expiresAt.getTime() <= wallClock) throw new RangeError('now is so old that the cached rows would already be expired');
  return { fetchedAt, expiresAt };
}

function describeFailure(error: unknown): IngestionFailure {
  if (error instanceof PlacesApiError) return { error: 'places_api', http_status: error.status };
  const code = (error as { code?: unknown } | null)?.code;
  if (typeof code === 'string' && /^[0-9A-Z]{5}$/.test(code)) return { error: 'database', sqlstate: code };
  return { error: 'unexpected' };
}

/** Ingests already-fetched records (fixtures, replays). Same guarantees as runLeadIngestion. */
export async function ingestPlaces(
  client: ClientBase,
  raw: readonly unknown[],
  query: PlacesQuery,
  options: IngestionOptions = {},
): Promise<IngestionReport> {
  return runLeadIngestion(client, new StaticPlacesSource(raw), query, options);
}

export async function runLeadIngestion(
  client: ClientBase,
  source: PlacesSource,
  query: PlacesQuery,
  options: IngestionOptions = {},
): Promise<IngestionReport> {
  const { fetchedAt, expiresAt } = cacheWindow(options);

  if (source.live) {
    const { rows: [sched] } = await client.query<{ ok: boolean }>(`select sales.cache_purge_scheduled() as ok`);
    if (!sched?.ok) {
      throw new PlacesLiveGateError(['the daily cache purge job (pg_cron p1-purge-lead-place-cache) is not scheduled']);
    }
  }

  const { rows: [run] } = await client.query<{ id: string }>(
    `insert into sales.lead_ingestion_runs (source, live, query_text, region_code) values ($1, $2, $3, $4) returning id`,
    [SOURCE, source.live, query.textQuery.slice(0, 200), query.regionCode ?? null],
  );
  const runId = run!.id;
  const report: IngestionReport = {
    runId, status: 'succeeded', failure: null, purgedExpired: 0, fetched: 0, inserted: 0, updated: 0, unchanged: 0,
    refreshed: 0, suppressed: 0, duplicatesInBatch: 0, rejected: {}, droppedFields: {},
  };

  await client.query('savepoint p1_ingest');
  try {
    const { rows: [p] } = await client.query<{ n: number }>(`select sales.purge_expired_place_cache() as n`);
    report.purgedExpired = p?.n ?? 0;
    const raw = await source.search(query);
    await upsertAll(client, runId, raw, fetchedAt, expiresAt, report);
    await client.query('release savepoint p1_ingest');
  } catch (error) {
    await client.query('rollback to savepoint p1_ingest');
    const failure = describeFailure(error);
    const failed: IngestionReport = {
      ...report, status: 'failed', failure, purgedExpired: 0, fetched: 0, inserted: 0, updated: 0, unchanged: 0,
      refreshed: 0, suppressed: 0, duplicatesInBatch: 0, rejected: {}, droppedFields: {},
    };
    await client.query(
      `update sales.lead_ingestion_runs set status = 'failed', finished_at = now(), failure = $2::jsonb where id = $1`,
      [runId, JSON.stringify(failure)],
    );
    await client.query(`select sales.record_ingestion_event($1, 'lead_ingestion.failed', 'error', $2::jsonb)`, [
      runId, JSON.stringify(failure),
    ]);
    return failed;
  }

  const counts = {
    purged_expired: report.purgedExpired, fetched: report.fetched, inserted: report.inserted, updated: report.updated,
    unchanged: report.unchanged, refreshed: report.refreshed, suppressed: report.suppressed,
    duplicates_in_batch: report.duplicatesInBatch, rejected: report.rejected, dropped_fields: report.droppedFields,
  };
  await client.query(
    `update sales.lead_ingestion_runs set status = 'succeeded', finished_at = now(), counts = $2::jsonb where id = $1`,
    [runId, JSON.stringify(counts)],
  );
  await client.query(`select sales.record_ingestion_event($1, 'lead_ingestion.completed', 'success', $2::jsonb)`, [
    runId, JSON.stringify(counts),
  ]);
  return report;
}

async function upsertAll(
  client: ClientBase,
  runId: string,
  raw: readonly unknown[],
  fetchedAt: Date,
  expiresAt: Date,
  report: IngestionReport,
): Promise<void> {
  report.fetched = raw.length;
  // 1. sanitize + normalize + in-batch dedupe (first occurrence wins).
  const batch = new Map<string, NormalizedPlace>();
  for (const item of raw) {
    const sanitized = sanitizePlace(item);
    if (!sanitized) {
      bump(report.rejected, 'invalid_record');
      continue;
    }
    for (const field of sanitized.droppedFields) bump(report.droppedFields, field);
    const normalized = normalizePlace(sanitized.place);
    if (!normalized.ok) {
      bump(report.rejected, normalized.reason);
      continue;
    }
    if (batch.has(normalized.value.placeId)) {
      report.duplicatesInBatch += 1;
      continue;
    }
    batch.set(normalized.value.placeId, normalized.value);
  }

  // 2. honour opt-outs / deletion requests before writing anything.
  const { rows: suppressedRows } = await client.query<{ place_id: string }>(
    `select place_id from sales.lead_suppressions where source = $1 and place_id = any($2::text[])`,
    [SOURCE, [...batch.keys()]],
  );
  const suppressed = new Set(suppressedRows.map((r) => r.place_id));

  // 3. idempotent upsert, in place_id order for deterministic results.
  for (const placeId of [...batch.keys()].sort()) {
    const place = batch.get(placeId)!;
    if (suppressed.has(placeId)) {
      report.suppressed += 1;
      continue;
    }
    const score = scoreLead(place);
    const inputs = JSON.stringify(scoreInputsJson(score));
    const hash = contentHash(place);

    const inserted = await client.query<{ id: string }>(
      `insert into sales.leads (source, place_id, source_url, score, score_version, score_inputs,
                                first_ingestion_run_id, last_ingestion_run_id)
       values ($1, $2, $3, $4, $5, $6::jsonb, $7, $7)
       on conflict (source, place_id) do nothing
       returning id`,
      [SOURCE, placeId, place.sourceUrl, score.score, score.version, inputs, runId],
    );

    let leadId: string;
    let outcome: 'inserted' | 'updated' | 'unchanged' | 'refreshed';
    if (inserted.rows[0]) {
      leadId = inserted.rows[0].id;
      outcome = 'inserted';
    } else {
      const { rows: [existing] } = await client.query<{
        id: string; same_score: boolean; old_hash: string | null;
      }>(
        `select l.id,
                (l.score = $3 and l.score_version = $4 and l.score_inputs = $5::jsonb and l.source_url = $6) as same_score,
                c.content_hash as old_hash
           from sales.leads l left join sales.lead_place_cache c on c.lead_id = l.id
          where l.source = $1 and l.place_id = $2`,
        [SOURCE, placeId, score.score, score.version, inputs, place.sourceUrl],
      );
      leadId = existing!.id;
      await client.query(
        `update sales.leads
            set score = $2, score_version = $3, score_inputs = $4::jsonb, source_url = $5,
                last_seen_at = now(), last_ingestion_run_id = $6
          where id = $1`,
        [leadId, score.score, score.version, inputs, place.sourceUrl, runId],
      );
      if (!existing!.same_score || (existing!.old_hash !== null && existing!.old_hash !== hash)) outcome = 'updated';
      else if (existing!.old_hash === null) outcome = 'refreshed';
      else outcome = 'unchanged';
    }

    await client.query(
      `insert into sales.lead_place_cache
         (lead_id, display_name, name_key, formatted_address, locality, country_code, primary_type,
          business_status, phone_e164, phone_kind, website_url, content_hash, fetched_at, expires_at)
       values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14)
       on conflict (lead_id) do update set
         display_name = excluded.display_name, name_key = excluded.name_key,
         formatted_address = excluded.formatted_address, locality = excluded.locality,
         country_code = excluded.country_code, primary_type = excluded.primary_type,
         business_status = excluded.business_status, phone_e164 = excluded.phone_e164,
         phone_kind = excluded.phone_kind, website_url = excluded.website_url,
         content_hash = excluded.content_hash, fetched_at = excluded.fetched_at, expires_at = excluded.expires_at`,
      [
        leadId, place.displayName, place.nameKey, place.formattedAddress, place.locality, place.countryCode,
        place.primaryType, place.businessStatus, place.phoneE164, place.phoneKind, place.websiteUrl, hash,
        fetchedAt, expiresAt,
      ],
    );
    report[outcome] += 1;
  }
}
