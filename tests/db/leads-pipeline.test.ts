// P1 leads (issue #6) against PostgreSQL: idempotent reruns, stored shape,
// prohibited-content exclusion, human review, retention/deletion, separation
// from gym/member data, and no outreach. Every test runs in a rolled-back
// transaction as service_role (the only role with access to schema sales).
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { describe, test } from 'node:test';
import type { ClientBase } from 'pg';
import { LEAD_REVIEW_STATUSES, LEAD_REVIEW_TRANSITIONS } from '../../src/domain/leads/review.ts';
import { PlacesLiveGateError } from '../../src/server/leads/live-gate.ts';
import { ingestPlaces, runLeadIngestion } from '../../src/server/leads/pipeline.ts';
import { PlacesApiError, StaticPlacesSource, type PlacesSource } from '../../src/server/leads/places-source.ts';
import { deleteLeadByPlaceId, LeadReviewError, purgeExpiredPlaceCache, setLeadReview } from '../../src/server/leads/review.ts';
import { anon, as as asCaller, PERMISSION_DENIED, rejects, rows, service, switchTo, U, user } from '../helpers/db.ts';

const fixture = JSON.parse(
  readFileSync(new URL('../fixtures/leads/places-text-search-kampala.json', import.meta.url), 'utf8'),
) as { places: Record<string, unknown>[] };
const QUERY = { textQuery: 'gyms in Kampala', regionCode: 'UG' };
const P1 = 'ChIJFixtureGym0000000001';
const P2 = 'ChIJFixtureGym0000000002';
const source = new StaticPlacesSource(fixture.places);

const ingest = (c: ClientBase, opts = {}) => runLeadIngestion(c, source, QUERY, opts);
const REVIEWER = 'ops:reviewer-1';

/** Seeds the operator allow-list as the database owner (as a deployment would), then runs as `caller`. */
async function as<T>(caller: Parameters<typeof asCaller>[0], fn: (c: ClientBase) => Promise<T>): Promise<T> {
  return asCaller(caller, async (c) => {
    await c.query('reset role');
    await c.query(
      `insert into sales.operators (operator_ref, active, deactivated_at)
       values ($1, true, null), ('ops:former', false, now()) on conflict do nothing`,
      [REVIEWER],
    );
    await switchTo(c, caller);
    return fn(c);
  });
}

/** Makes every cached row look 40 days old (expired 10 days ago). */
const ageCache = (c: ClientBase) =>
  c.query(`update sales.lead_place_cache set fetched_at = now() - interval '40 days', expires_at = now() - interval '10 days'`);

async function snapshot(c: ClientBase) {
  return (
    await c.query(
      `select l.id, l.place_id, l.score, l.score_inputs, l.review_status, l.created_at, l.updated_at,
              l.first_ingestion_run_id, c.content_hash
         from sales.leads l left join sales.lead_place_cache c on c.lead_id = l.id order by l.place_id`,
    )
  ).rows;
}
const leadId = async (c: ClientBase, placeId: string) =>
  (await c.query<{ id: string }>(`select id from sales.leads where place_id = $1`, [placeId])).rows[0]!.id;
const eventCount = async (c: ClientBase, action: string) =>
  Number((await c.query(`select count(*) from sales.lead_events where action = $1`, [action])).rows[0].count);

describe('AC1: idempotent reruns', () => {
  test('first run inserts each distinct valid place once and reports rejects/duplicates', async () => {
    await as(service, async (c) => {
      const r = await ingest(c);
      assert.equal(r.fetched, 8);
      assert.equal(r.inserted, 5);
      assert.equal(r.duplicatesInBatch, 1);
      assert.deepEqual(r.rejected, { invalid_record: 1, missing_name: 1 });
      assert.deepEqual(
        Object.keys(r.droppedFields).sort(),
        ['editorialSummary', 'googleMapsUri', 'location', 'photos', 'rating', 'reviews', 'userRatingCount'],
      );
      assert.equal(Number((await c.query('select count(*) from sales.leads')).rows[0].count), 5);
    });
  });

  test('re-running the same source data creates no duplicates and changes nothing material', async () => {
    await as(service, async (c) => {
      const first = await ingest(c);
      const before = await snapshot(c);
      const created = await eventCount(c, 'lead.created');
      const second = await ingest(c);
      const third = await ingest(c);
      for (const r of [second, third]) {
        assert.deepEqual(
          { inserted: r.inserted, updated: r.updated, unchanged: r.unchanged, refreshed: r.refreshed },
          { inserted: 0, updated: 0, unchanged: 5, refreshed: 0 },
        );
      }
      assert.deepEqual(await snapshot(c), before, 'ids, scores, review state, timestamps and content hash are stable');
      assert.equal(await eventCount(c, 'lead.created'), created);
      assert.equal(await eventCount(c, 'lead.updated'), 0);
      const { rows: [l] } = await c.query(
        `select first_ingestion_run_id, last_ingestion_run_id from sales.leads where place_id = $1`, [P1],
      );
      assert.equal(l.first_ingestion_run_id, first.runId);
      assert.equal(l.last_ingestion_run_id, third.runId, 'reruns are recorded as re-observations');
      assert.equal(Number((await c.query('select count(*) from sales.lead_ingestion_runs')).rows[0].count), 3);
    });
  });

  test('a rerun preserves human review decisions', async () => {
    await as(service, async (c) => {
      await ingest(c);
      await setLeadReview(c, { leadId: await leadId(c, P1), to: 'approved', reviewer: REVIEWER, reason: 'good_fit' });
      const r = await ingest(c);
      assert.equal(r.inserted, 0);
      const { rows: [l] } = await c.query(`select review_status, reviewed_by from sales.leads where place_id = $1`, [P1]);
      assert.deepEqual(l, { review_status: 'approved', reviewed_by: REVIEWER });
    });
  });

  test('changed source data updates the same lead (no duplicate) and audits only column names and score', async () => {
    await as(service, async (c) => {
      await ingest(c);
      const id = await leadId(c, P2);
      const changed = fixture.places.map((p) =>
        p.id === P2 ? { ...p, websiteUri: 'https://ntinda-fixture.example/' } : p,
      );
      const r = await ingestPlaces(c, changed, QUERY);
      assert.equal(r.inserted, 0);
      assert.equal(r.updated, 1);
      assert.equal(r.unchanged, 4);
      assert.equal(await leadId(c, P2), id);
      const { rows: [e] } = await c.query(
        `select metadata from sales.lead_events where action = 'lead.updated' and lead_id = $1`, [id],
      );
      assert.deepEqual(e.metadata, { changed: ['score', 'score_inputs'], score: { from: 90, to: 100 } });
      const cache = await c.query(`select website_url from sales.lead_place_cache where lead_id = $1`, [id]);
      assert.equal(cache.rows[0].website_url, 'https://ntinda-fixture.example');
    });
  });

  test('concurrent-style duplicate insert is impossible at the database level', async () => {
    await as(service, async (c) => {
      await ingest(c);
      await assert.rejects(
        c.query(
          `insert into sales.leads (source, place_id, source_url, score, score_version, score_inputs)
           values ('google_places', $1, 'https://x.example', 1, 'p1-v1', '{}')`,
          [P1],
        ),
        (e: { code?: string }) => e.code === '23505',
      );
    });
  });
});

describe('AC2: stored source identity, normalized fields, score inputs/result and audit timestamps', () => {
  test('durable lead + cached normalized content + run + events', async () => {
    await as(service, async (c) => {
      const r = await ingest(c);
      const { rows: [l] } = await c.query(`select * from sales.leads where place_id = $1`, [P1]);
      assert.equal(l.source, 'google_places');
      assert.equal(l.source_url, `https://www.google.com/maps/place/?q=place_id:${P1}`);
      assert.equal(l.score, 100);
      assert.equal(l.score_version, 'p1-v1');
      assert.equal(l.score_inputs.disqualified, null);
      assert.deepEqual(
        l.score_inputs.factors.map((f: { key: string; points: number }) => [f.key, f.points]),
        [['category', 30], ['operational', 20], ['reachable_phone', 20], ['website', 10], ['in_country', 10], ['in_catchment', 10]],
      );
      assert.equal(l.review_status, 'pending_review');
      assert.equal(l.first_ingestion_run_id, r.runId);
      for (const k of ['first_seen_at', 'last_seen_at', 'created_at', 'updated_at']) assert.ok(l[k] instanceof Date, k);

      const { rows: [cache] } = await c.query(`select * from sales.lead_place_cache where lead_id = $1`, [l.id]);
      assert.equal(cache.display_name, 'Fixture Fitness Kampala');
      assert.equal(cache.name_key, 'fixture fitness kampala');
      assert.equal(cache.phone_e164, '+256772000101');
      assert.equal(cache.phone_kind, 'mobile');
      assert.equal(cache.website_url, 'https://fixture-fitness.example');
      assert.equal(cache.locality, 'Kampala');
      assert.equal(cache.country_code, 'UG');
      assert.equal(cache.expires_at.getTime() - cache.fetched_at.getTime(), 30 * 86_400_000);

      const { rows: [run] } = await c.query(`select * from sales.lead_ingestion_runs where id = $1`, [r.runId]);
      assert.equal(run.status, 'succeeded');
      assert.equal(run.query_text, 'gyms in Kampala');
      assert.equal(run.counts.inserted, 5);
      assert.ok(run.started_at instanceof Date && run.finished_at instanceof Date);

      const ev = await c.query(
        `select action, actor_type, occurred_at, metadata from sales.lead_events where lead_id = $1`, [l.id],
      );
      assert.equal(ev.rows.length, 1);
      assert.equal(ev.rows[0].action, 'lead.created');
      assert.equal(ev.rows[0].actor_type, 'service');
      assert.ok(ev.rows[0].occurred_at instanceof Date);
      assert.deepEqual(ev.rows[0].metadata, { score: 100, score_version: 'p1-v1', review_status: 'pending_review' });
      assert.equal(await eventCount(c, 'lead_ingestion.completed'), 1);
    });
  });

  test('disqualified and foreign leads keep explainable inputs', async () => {
    await as(service, async (c) => {
      await ingest(c);
      const { rows } = await c.query(
        `select l.place_id, l.score, l.score_inputs->>'disqualified' as dq, c.phone_e164
           from sales.leads l join sales.lead_place_cache c on c.lead_id = l.id order by l.place_id`,
      );
      assert.deepEqual(
        rows.map((r) => [r.place_id.slice(-1), r.score, r.dq, r.phone_e164]),
        [
          ['1', 100, null, '+256772000101'],
          ['2', 90, null, '+256414000202'],
          ['3', 40, null, null],
          ['4', 0, 'closed_permanently', '+256701000404'],
          ['5', 50, null, null],
        ],
      );
    });
  });
});

describe('AC3: no prohibited third-party content, no outreach', () => {
  test('nothing from reviews, photos, ratings, summaries, coordinates or maps URI is persisted anywhere in sales', async () => {
    await as(service, async (c) => {
      await ingest(c);
      const dump = (
        await c.query(
          `select string_agg(t, '\n') as all from (
             select row_to_json(x)::text t from sales.leads x union all
             select row_to_json(x)::text from sales.lead_place_cache x union all
             select row_to_json(x)::text from sales.lead_ingestion_runs x union all
             select row_to_json(x)::text from sales.lead_events x union all
             select row_to_json(x)::text from sales.lead_suppressions x) s`,
        )
      ).rows[0].all as string;
      for (const needle of [
        'FIXTURE-REVIEW-TEXT', 'FIXTURE-REVIEWER-NAME', 'FIXTURE-PHOTO', 'FIXTURE-PHOTOGRAPHER', 'FIXTURE-EDITORIAL',
        'cid=0000000000000000001', '0.3136', '32.5811', 'utm_source', '+254700000505',
      ]) {
        assert.ok(!dump.includes(needle), `persisted prohibited content: ${needle}`);
      }
    });
  });

  test('the sales schema has no column for reviews, photos, ratings, coordinates or message/outreach state', async () => {
    const cols = await rows<{ table_name: string; column_name: string }>(
      service,
      `select table_name, column_name from information_schema.columns where table_schema = 'sales'`,
    );
    assert.ok(cols.length > 20);
    const forbidden = /review_text|reviews|photo|rating|lat|lng|longitude|location|summary|outreach|message|whatsapp|sms|email|contacted|sent_at|campaign/;
    for (const col of cols) assert.doesNotMatch(col.column_name, forbidden, `${col.table_name}.${col.column_name}`);
    const tables = await rows<{ table_name: string }>(
      service, `select table_name from information_schema.tables where table_schema = 'sales'`,
    );
    assert.deepEqual(
      tables.map((t) => t.table_name).sort(),
      ['lead_events', 'lead_ingestion_runs', 'lead_place_cache', 'lead_suppressions', 'leads', 'operators'],
    );
  });

  test('review status vocabulary has no outreach/contacted state', async () => {
    const labels = await rows<{ e: string }>(
      service, `select unnest(enum_range(null::sales.lead_review_status))::text as e`,
    );
    assert.deepEqual(labels.map((l) => l.e), [...LEAD_REVIEW_STATUSES]);
  });
});

describe('AC4: explicit human review, separate from gym/member authorization', () => {
  test('database transitions mirror src/domain/leads/review.ts', async () => {
    const pairs = await rows<{ f: string; t: string; ok: boolean }>(
      service,
      `select f::text, t::text, sales.is_allowed_review_transition(f, t) as ok
         from unnest(enum_range(null::sales.lead_review_status)) f, unnest(enum_range(null::sales.lead_review_status)) t
        where f <> t`,
    );
    for (const p of pairs) {
      const expected = (LEAD_REVIEW_TRANSITIONS as Record<string, readonly string[]>)[p.f]!.includes(p.t);
      assert.equal(p.ok, expected, `${p.f} -> ${p.t}`);
    }
  });

  test('valid path records reviewer, time and an operator audit event', async () => {
    await as(service, async (c) => {
      await ingest(c);
      const id = await leadId(c, P1);
      for (const [to, reason] of [['approved', 'good_fit'], ['rejected', 'out_of_area'], ['pending_review', 'needs_more_info']] as const) {
        await setLeadReview(c, { leadId: id, to, reviewer: REVIEWER, reason });
      }
      const { rows: [l] } = await c.query(`select review_status, reviewed_by, reviewed_at, review_reason from sales.leads where id = $1`, [id]);
      assert.equal(l.review_status, 'pending_review');
      assert.equal(l.review_reason, 'needs_more_info');
      assert.equal(l.reviewed_by, REVIEWER);
      assert.ok(l.reviewed_at instanceof Date);
      const ev = await c.query(
        `select actor_type, actor_ref, metadata from sales.lead_events where action = 'lead.review_changed' and lead_id = $1 order by id`,
        [id],
      );
      assert.equal(ev.rows.length, 3);
      for (const e of ev.rows) {
        assert.equal(e.actor_type, 'operator');
        assert.equal(e.actor_ref, REVIEWER);
      }
      assert.deepEqual(ev.rows.map((e) => e.metadata.reason).sort(), ['good_fit', 'needs_more_info', 'out_of_area']);
    });
  });

  test('invalid transitions, reviewer-less changes and pre-approved inserts are rejected by the database', async () => {
    await as(service, async (c) => {
      await ingest(c);
      const id = await leadId(c, P1);
      await setLeadReview(c, { leadId: id, to: 'rejected', reviewer: REVIEWER });
      await assert.rejects(setLeadReview(c, { leadId: id, to: 'approved', reviewer: REVIEWER }), LeadReviewError);
      await assert.rejects(setLeadReview(c, { leadId: id, to: 'approved', reviewer: 'bad reviewer!' }), LeadReviewError);
      await c.query('savepoint s');
      await assert.rejects(c.query(`update sales.leads set review_status = 'approved' where id = $1`, [id]), /invalid lead review transition/);
      await c.query('rollback to savepoint s');
      const id2 = await leadId(c, P2);
      await assert.rejects(
        c.query(`update sales.leads set review_status = 'approved', reviewed_by = null where id = $1`, [id2]),
        /requires reviewed_by/,
      );
      await c.query('rollback to savepoint s');
      await assert.rejects(
        c.query(
          `insert into sales.leads (source, place_id, source_url, score, score_version, score_inputs, review_status, reviewed_by, reviewed_at)
           values ('google_places', 'ChIJFixturePreApproved1', 'https://x.example', 1, 'p1-v1', '{}', 'approved', 'ops:x', now())`,
        ),
        /must start in pending_review/,
      );
      await c.query('rollback to savepoint s');
      await assert.rejects(
        c.query(`update sales.leads set place_id = 'ChIJFixtureMovedPlace1' where id = $1`, [id2]),
        /immutable|permission denied/,
      );
    });
  });

  test('do_not_contact is terminal and suppresses the place on future runs', async () => {
    await as(service, async (c) => {
      await ingest(c);
      const id = await leadId(c, P1);
      await setLeadReview(c, { leadId: id, to: 'do_not_contact', reviewer: REVIEWER });
      const sup = await c.query(`select reason, recorded_by from sales.lead_suppressions where place_id = $1`, [P1]);
      assert.deepEqual(sup.rows, [{ reason: 'do_not_contact', recorded_by: REVIEWER }]);
      await assert.rejects(setLeadReview(c, { leadId: id, to: 'pending_review', reviewer: REVIEWER }), LeadReviewError);
      const r = await ingest(c);
      assert.equal(r.suppressed, 1);
      assert.equal(r.unchanged, 4);
    });
  });

  test('sales schema is invisible to anon and authenticated (including gym owners)', async () => {
    const priv = await rows<{ anon: boolean; authn: boolean; svc: boolean }>(
      service,
      `select has_schema_privilege('anon', 'sales', 'USAGE') as anon,
              has_schema_privilege('authenticated', 'sales', 'USAGE') as authn,
              has_schema_privilege('service_role', 'sales', 'USAGE') as svc`,
    );
    assert.deepEqual(priv, [{ anon: false, authn: false, svc: true }]);
    for (const caller of [anon, user(U.ownerA), user(U.outsider)]) {
      await rejects(caller, 'select * from sales.leads', [], '42501', PERMISSION_DENIED);
      await rejects(caller, 'select * from sales.lead_place_cache', [], '42501', PERMISSION_DENIED);
    }
    await rejects(user(U.ownerA), `select sales.purge_expired_place_cache(now())`, [], '42501', PERMISSION_DENIED);
  });

  test('no foreign key links sales and public (gym/member) tables in either direction', async () => {
    const fks = await rows(
      service,
      `select c.conname from pg_constraint c
         join pg_class src on src.oid = c.conrelid join pg_namespace sn on sn.oid = src.relnamespace
         join pg_class dst on dst.oid = c.confrelid join pg_namespace dn on dn.oid = dst.relnamespace
        where c.contype = 'f' and sn.nspname <> dn.nspname and 'sales' in (sn.nspname, dn.nspname)`,
    );
    assert.deepEqual(fks, []);
  });

  test('ingestion and review never write to gym/member tenant tables or their audit trail', async () => {
    await as(service, async (c) => {
      const count = async () =>
        (await c.query(
          `select (select count(*) from public.audit_events) a, (select count(*) from public.gym_memberships) m,
                  (select count(*) from public.profiles) p`,
        )).rows[0];
      const before = await count();
      await ingest(c);
      await setLeadReview(c, { leadId: await leadId(c, P1), to: 'approved', reviewer: REVIEWER });
      await deleteLeadByPlaceId(c, { placeId: P2, reason: 'opt_out', recordedBy: REVIEWER });
      assert.deepEqual(await count(), before);
    });
  });
});

describe('retention, opt-out and deletion', () => {
  test('cached Places content expires and is purged; durable lead rows remain; a rerun refreshes it', async () => {
    await as(service, async (c) => {
      await ingest(c);
      await ageCache(c);
      const purged = await purgeExpiredPlaceCache(c);
      assert.equal(purged, 5);
      assert.equal(Number((await c.query('select count(*) from sales.lead_place_cache')).rows[0].count), 0);
      assert.equal(Number((await c.query('select count(*) from sales.leads')).rows[0].count), 5);
      const ev = await c.query(`select metadata from sales.lead_events where action = 'lead_cache.purged'`);
      assert.deepEqual(ev.rows.map((r) => r.metadata), [{ purged: 5 }]);
      const r = await ingest(c);
      assert.deepEqual({ inserted: r.inserted, refreshed: r.refreshed }, { inserted: 0, refreshed: 5 });
      assert.equal(await purgeExpiredPlaceCache(c), 0, 'fresh cache is not purged');
    });
  });

  test('every ingestion run deletes expired cache rows before it fetches (execution, not just validation)', async () => {
    await as(service, async (c) => {
      await ingest(c);
      await ageCache(c);
      const r = await ingestPlaces(c, [], QUERY);
      assert.equal(r.purgedExpired, 5);
      assert.equal(Number((await c.query('select count(*) from sales.lead_place_cache')).rows[0].count), 0);
      const { rows: [run] } = await c.query(`select counts from sales.lead_ingestion_runs where id = $1`, [r.runId]);
      assert.equal(run.counts.purged_expired, 5);
    });
  });

  test('npm run leads:purge deletes expired rows as service_role (operational command)', async () => {
    const { spawnSync } = await import('node:child_process');
    const out = spawnSync(process.execPath, ['scripts/purge-lead-cache.ts'], {
      cwd: new URL('../..', import.meta.url).pathname,
      env: { ...process.env, LEADS_DATABASE_URL: process.env.TEST_DATABASE_URL },
      encoding: 'utf8',
    });
    assert.equal(out.status, 0, out.stderr);
    assert.match(out.stdout, /^purged \d+ expired lead_place_cache rows/);
    assert.ok(!out.stdout.includes('postgres://') && !out.stderr.includes('postgres://'));
  });

  test('pg_cron schedule: installed by sales.schedule_cache_purge() when pg_cron exists, absent otherwise', async () => {
    await asCaller(service, async (c) => {
      await c.query('reset role');
      assert.equal((await c.query(`select sales.schedule_cache_purge() as ok`)).rows[0].ok, false, 'no pg_cron in plain Postgres');
      assert.equal((await c.query(`select sales.cache_purge_scheduled() as ok`)).rows[0].ok, false);
      await installFakePgCron(c);
      assert.equal((await c.query(`select sales.schedule_cache_purge() as ok`)).rows[0].ok, true);
      const job = (await c.query(`select jobname, schedule, command, active from cron.job`)).rows;
      assert.deepEqual(job, [{
        jobname: 'p1-purge-lead-place-cache', schedule: '17 3 * * *', command: 'select sales.purge_expired_place_cache()', active: true,
      }]);
      await switchTo(c, service);
      assert.equal((await c.query(`select sales.cache_purge_scheduled() as ok`)).rows[0].ok, true);
      await assert.rejects(c.query(`select sales.schedule_cache_purge()`), /permission denied/);
    });
  });

  test('cache TTL is capped at 30 days and fetch time cannot produce already-expired rows', async () => {
    await as(service, async (c) => {
      await assert.rejects(ingest(c, { cacheTtlDays: 31 }), RangeError);
      await assert.rejects(ingest(c, { cacheTtlDays: 0 }), RangeError);
      await assert.rejects(ingest(c, { now: new Date(Date.now() - 40 * 86_400_000) }), /already be expired/);
      await assert.rejects(ingest(c, { now: new Date(Date.now() + 86_400_000) }), /future/);
      await assert.rejects(ingest(c, { now: new Date('nope') }), RangeError);
      assert.equal(Number((await c.query('select count(*) from sales.lead_ingestion_runs')).rows[0].count), 0, 'rejected before any write');
    });
  });

  test('cache TTL is capped at 30 days in the database too', async () => {
    await as(service, async (c) => {
      await ingest(c, { cacheTtlDays: 7 });
      const { rows: [x] } = await c.query(`select expires_at - fetched_at as ttl from sales.lead_place_cache limit 1`);
      assert.equal(x.ttl.days, 7);
      await assert.rejects(
        c.query(`update sales.lead_place_cache set expires_at = fetched_at + interval '31 days'`),
        (e: { code?: string }) => e.code === '23514',
      );
    });
  });

  test('opt-out deletes lead + cached content, keeps only place_id suppression, and reruns never re-create it', async () => {
    await as(service, async (c) => {
      await ingest(c);
      const id = await leadId(c, P1);
      assert.deepEqual(await deleteLeadByPlaceId(c, { placeId: P1, reason: 'opt_out', recordedBy: REVIEWER }), { deleted: true });
      assert.equal((await c.query(`select 1 from sales.leads where place_id = $1`, [P1])).rowCount, 0);
      assert.equal((await c.query(`select 1 from sales.lead_place_cache where lead_id = $1`, [id])).rowCount, 0);
      const { rows: [s] } = await c.query(`select * from sales.lead_suppressions where place_id = $1`, [P1]);
      assert.deepEqual(Object.keys(s).sort(), ['created_at', 'id', 'place_id', 'reason', 'recorded_by', 'source']);
      assert.equal(s.reason, 'opt_out');
      const actions = (await c.query(
        `select action from sales.lead_events where place_id = $1 order by occurred_at, action`, [P1],
      )).rows.map((r) => r.action);
      for (const a of ['lead.created', 'lead.deletion_requested', 'lead.deleted', 'lead.suppressed']) assert.ok(actions.includes(a), a);

      const r = await ingest(c);
      assert.equal(r.suppressed, 1);
      assert.equal(r.inserted, 0);
      assert.equal((await c.query(`select 1 from sales.leads where place_id = $1`, [P1])).rowCount, 0);
      // Idempotent: a repeated request is harmless.
      assert.deepEqual(await deleteLeadByPlaceId(c, { placeId: P1, reason: 'deletion_request', recordedBy: REVIEWER }), { deleted: false });
    });
  });

  test('lead audit events are append-only and contain no cached contact data', async () => {
    await as(service, async (c) => {
      await ingest(c);
      const all = (await c.query(`select metadata::text m, coalesce(actor_ref, '') r from sales.lead_events`)).rows;
      for (const e of all) {
        for (const pii of ['+256772000101', 'Fixture Fitness Kampala', 'fixture-fitness.example', 'Plot 1']) {
          assert.ok(!e.m.includes(pii) && !e.r.includes(pii), `event leaks ${pii}`);
        }
      }
      await c.query('savepoint s');
      await assert.rejects(c.query(`update sales.lead_events set action = 'x.y'`), /append-only|permission denied/);
      await c.query('rollback to savepoint s');
      await assert.rejects(c.query(`delete from sales.lead_events`), /append-only|permission denied/);
    });
  });

  test('service_role cannot forge operator events, operators or suppressions, nor bypass deletion', async () => {
    await as(service, async (c) => {
      await ingest(c);
      const tries: [string, unknown[]][] = [
        [`insert into sales.lead_events (actor_type, actor_ref, action, result) values ('operator', 'ops:fake', 'lead.review_changed', 'success')`, []],
        [`insert into sales.operators (operator_ref) values ('ops:minted')`, []],
        [`insert into sales.lead_suppressions (source, place_id, reason, recorded_by) values ('google_places', $1, 'opt_out', $2)`, [P2, REVIEWER]],
        [`delete from sales.leads where place_id = $1`, [P2]],
      ];
      for (const [sql, params] of tries) {
        await c.query('savepoint s');
        await assert.rejects(c.query(sql, params), /permission denied/, sql);
        await c.query('rollback to savepoint s');
      }
      await assert.rejects(c.query(`select sales.record_ingestion_event(gen_random_uuid(), 'lead.review_changed', 'success', '{}')`), /only lead_ingestion/);
      await c.query('rollback to savepoint s');
    });
  });

  test('unknown or deactivated operators cannot review or record opt-outs', async () => {
    await as(service, async (c) => {
      await ingest(c);
      const id = await leadId(c, P1);
      for (const reviewer of ['ops:unknown', 'ops:former']) {
        await c.query('savepoint s');
        await assert.rejects(setLeadReview(c, { leadId: id, to: 'approved', reviewer }), /not an active sales operator|violates foreign key/);
        await c.query('rollback to savepoint s');
        await assert.rejects(deleteLeadByPlaceId(c, { placeId: P1, reason: 'opt_out', recordedBy: reviewer }), /not an active sales operator/);
        await c.query('rollback to savepoint s');
      }
      assert.equal((await c.query(`select review_status from sales.leads where id = $1`, [id])).rows[0].review_status, 'pending_review');
    });
  });

  test('service_role cannot truncate or alter lead history', async () => {
    await as(service, async (c) => {
      await switchTo(c, service);
      await assert.rejects(c.query('truncate sales.lead_events'), /permission denied/);
    });
  });
});

async function installFakePgCron(c: ClientBase): Promise<void> {
  // Minimal stand-in for pg_cron's cron.schedule / cron.job (rolled back with the test).
  await c.query(`create schema cron`);
  await c.query(`create table cron.job (jobid bigserial primary key, jobname text unique, schedule text, command text, active boolean not null default true)`);
  await c.query(`create function cron.schedule(text, text, text) returns bigint language sql as $$
    insert into cron.job (jobname, schedule, command) values ($1, $2, $3)
    on conflict (jobname) do update set schedule = excluded.schedule, command = excluded.command returning jobid $$`);
}

const throwingSource = (error: Error, live = false): PlacesSource => ({
  name: 'google_places', live, search: async () => { throw error; },
});

describe('failed runs are recorded without secrets', () => {
  const KEY = 'fixture-places-key-not-real-0001';

  test('a Places API failure marks the run failed with class + HTTP status only, and writes no leads', async () => {
    await as(service, async (c) => {
      const r = await runLeadIngestion(c, throwingSource(new PlacesApiError(503, `upstream said ${KEY}`)), QUERY);
      assert.equal(r.status, 'failed');
      assert.deepEqual(r.failure, { error: 'places_api', http_status: 503 });
      const { rows: [run] } = await c.query(`select status, failure, finished_at from sales.lead_ingestion_runs where id = $1`, [r.runId]);
      assert.equal(run.status, 'failed');
      assert.deepEqual(run.failure, { error: 'places_api', http_status: 503 });
      assert.ok(run.finished_at instanceof Date);
      const ev = await c.query(`select result, metadata from sales.lead_events where action = 'lead_ingestion.failed'`);
      assert.deepEqual(ev.rows, [{ result: 'error', metadata: { error: 'places_api', http_status: 503 } }]);
      assert.equal(Number((await c.query('select count(*) from sales.leads')).rows[0].count), 0);
      const dump = (await c.query(`select string_agg(row_to_json(x)::text, '') t from sales.lead_events x`)).rows[0].t as string;
      assert.ok(!dump.includes(KEY));
    });
  });

  test('an unexpected error is recorded without its message; earlier data is untouched', async () => {
    await as(service, async (c) => {
      await ingest(c);
      const before = await snapshot(c);
      const r = await runLeadIngestion(c, throwingSource(new Error(`boom ${KEY}`)), QUERY);
      assert.deepEqual(r.failure, { error: 'unexpected' });
      assert.deepEqual(await snapshot(c), before);
      const runs = (await c.query(`select status, failure::text f from sales.lead_ingestion_runs order by started_at, status`)).rows;
      assert.deepEqual(runs.map((x) => x.status).sort(), ['failed', 'succeeded']);
      assert.ok(runs.every((x) => !(x.f ?? '').includes('boom')));
    });
  });

  test('a database error mid-run is rolled back to the savepoint and recorded by SQLSTATE', async () => {
    await as(service, async (c) => {
      // Force a constraint failure on the cache insert (rolled back with the test).
      await c.query('reset role');
      await c.query(`alter table sales.lead_place_cache add constraint p1_test_reject check (false) not valid`);
      await switchTo(c, service);
      const r = await ingest(c);
      assert.equal(r.status, 'failed');
      assert.deepEqual(r.failure, { error: 'database', sqlstate: '23514' });
      assert.equal(Number((await c.query('select count(*) from sales.leads')).rows[0].count), 0, 'partial writes rolled back');
    });
  });
});

describe('live-source preconditions', () => {
  const liveFixture: PlacesSource = { name: 'google_places', live: true, search: async () => structuredClone(fixture.places) };

  test('a live source is refused while the pg_cron purge job is not scheduled', async () => {
    await as(service, async (c) => {
      await assert.rejects(runLeadIngestion(c, liveFixture, QUERY), PlacesLiveGateError);
      assert.equal(Number((await c.query('select count(*) from sales.lead_ingestion_runs')).rows[0].count), 0);
    });
  });

  test('with the purge job scheduled, a live run proceeds and is marked live', async () => {
    await as(service, async (c) => {
      await c.query('reset role');
      await installFakePgCron(c);
      await c.query(`select sales.schedule_cache_purge()`);
      await switchTo(c, service);
      const r = await runLeadIngestion(c, liveFixture, QUERY);
      assert.equal(r.status, 'succeeded');
      assert.equal(r.inserted, 5);
      const { rows: [run] } = await c.query(`select live from sales.lead_ingestion_runs where id = $1`, [r.runId]);
      assert.equal(run.live, true);
    });
  });
});
