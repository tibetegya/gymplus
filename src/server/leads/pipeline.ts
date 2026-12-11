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
// * `client` must already run as service_role (see withCaller) inside a
//   transaction; the whole run commits or rolls back together.
import { createHash } from 'node:crypto';
import type { ClientBase } from 'pg';
import { normalizePlace, type NormalizedPlace } from '../../domain/leads/normalize.ts';
import { sanitizePlace } from '../../domain/leads/places.ts';
import { scoreInputsJson, scoreLead } from '../../domain/leads/score.ts';
import type { PlacesQuery, PlacesSource } from './places-source.ts';

export const MAX_CACHE_TTL_DAYS = 30;

export interface IngestionOptions {
  /** Fetch time used for cache expiry (defaults to now). */
  now?: Date;
  /** Days the normalized Places content may be cached; 1–30, default 30. */
  cacheTtlDays?: number;
}

export interface IngestionReport {
  runId: string;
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

export async function runLeadIngestion(
  client: ClientBase,
  source: PlacesSource,
  query: PlacesQuery,
  options: IngestionOptions = {},
): Promise<IngestionReport> {
  const raw = await source.search(query);
  return ingestPlaces(client, raw, query, options);
}

export async function ingestPlaces(
  client: ClientBase,
  raw: readonly unknown[],
  query: PlacesQuery,
  options: IngestionOptions = {},
): Promise<IngestionReport> {
  const ttlDays = options.cacheTtlDays ?? MAX_CACHE_TTL_DAYS;
  if (!Number.isInteger(ttlDays) || ttlDays < 1 || ttlDays > MAX_CACHE_TTL_DAYS) {
    throw new RangeError(`cacheTtlDays must be an integer between 1 and ${MAX_CACHE_TTL_DAYS}`);
  }
  const fetchedAt = options.now ?? new Date();
  const expiresAt = new Date(fetchedAt.getTime() + ttlDays * 86_400_000);

  const { rows: [run] } = await client.query<{ id: string }>(
    `insert into sales.lead_ingestion_runs (source, query_text, region_code) values ($1, $2, $3) returning id`,
    [SOURCE, query.textQuery.slice(0, 200), query.regionCode ?? null],
  );
  const runId = run!.id;

  const report: IngestionReport = {
    runId, fetched: raw.length, inserted: 0, updated: 0, unchanged: 0, refreshed: 0, suppressed: 0,
    duplicatesInBatch: 0, rejected: {}, droppedFields: {},
  };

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

  const counts = {
    fetched: report.fetched, inserted: report.inserted, updated: report.updated, unchanged: report.unchanged,
    refreshed: report.refreshed, suppressed: report.suppressed, duplicates_in_batch: report.duplicatesInBatch,
    rejected: report.rejected, dropped_fields: report.droppedFields,
  };
  await client.query(
    `update sales.lead_ingestion_runs set status = 'succeeded', finished_at = now(), counts = $2::jsonb where id = $1`,
    [runId, JSON.stringify(counts)],
  );
  await client.query(
    `insert into sales.lead_events (actor_type, action, ingestion_run_id, result, metadata)
     values ('service', 'lead_ingestion.completed', $1, 'success', $2::jsonb)`,
    [runId, JSON.stringify(counts)],
  );
  return report;
}
