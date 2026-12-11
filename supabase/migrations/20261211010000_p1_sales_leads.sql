-- =============================================================================
-- P1 (issue #6): sales lead discovery, normalization and scoring.
--
-- NON-BLOCKING TRACK. Nothing in W1–W5 or the thin member pilot depends on
-- this schema; it can be left unapplied, dropped or rolled back independently.
--
-- Boundary
--   * Everything lives in schema `sales`, which is NOT exposed through
--     PostgREST (Supabase exposes `public` only) and has USAGE for
--     service_role only. anon/authenticated cannot see or touch it.
--   * No table here references gyms, profiles, gym_memberships, subscriptions
--     or any other W1 tenant/authorization table, and no W1 table references
--     sales. A lead's human-review state is not an authorization grant, and
--     sales operators are not gym members.
--   * W1 is not modified. The only shared contract used is
--     private.redact_jsonb / private.redact_text (read-only reuse of the W1
--     redaction rules for lead audit metadata).
--
-- Google Places data policy (see docs/leads/P1_LEAD_PIPELINE.md)
--   * place_id may be stored indefinitely -> sales.leads.place_id.
--   * Other Places content (name, address, phone, website, status, types) is
--     cached ONLY in sales.lead_place_cache with expires_at at most 30 days
--     after fetch. Expired rows are DELETED by sales.purge_expired_place_cache(),
--     which runs (a) at the start of every ingestion run, (b) daily via pg_cron
--     when available (sales.schedule_cache_purge()), and (c) on demand via
--     `npm run leads:purge`. Live (non-fixture) ingestion refuses to start
--     unless the pg_cron purge job is scheduled (sales.cache_purge_scheduled()).
--   * Reviews, photos, ratings, editorial/generative summaries and
--     coordinates are never persisted (there are no columns for them), and
--     durable rows carry no free text (review reasons are fixed codes).
-- =============================================================================

create schema if not exists sales;
revoke all on schema sales from public, anon, authenticated;
grant usage on schema sales to service_role;

create type sales.lead_source as enum ('google_places');
-- Human review is explicit. There is deliberately no "contacted"/"sent"
-- state: this pipeline never performs outreach.
create type sales.lead_review_status as enum ('pending_review', 'approved', 'rejected', 'do_not_contact');

-- -----------------------------------------------------------------------------
-- Sales operators: the allow-list of humans who may review leads or record
-- opt-outs. Managed only by the database owner (no service_role write grant),
-- so a server job holding the service key cannot mint a reviewer identity.
-- -----------------------------------------------------------------------------
create table sales.operators (
  operator_ref   text primary key check (operator_ref ~ '^[A-Za-z0-9._:@-]{1,128}$'),
  active         boolean not null default true,
  created_at     timestamptz not null default now(),
  deactivated_at timestamptz,
  constraint operators_deactivated check (active = (deactivated_at is null))
);

-- -----------------------------------------------------------------------------
-- Ingestion runs (source/audit metadata for each pipeline execution)
-- -----------------------------------------------------------------------------
create table sales.lead_ingestion_runs (
  id            uuid primary key default gen_random_uuid(),
  source        sales.lead_source not null,
  live          boolean not null default false,
  query_text    text not null check (length(query_text) between 1 and 200),
  region_code   text check (region_code ~ '^[A-Z]{2}$'),
  status        text not null default 'running' check (status in ('running', 'succeeded', 'failed')),
  counts        jsonb not null default '{}'::jsonb check (jsonb_typeof(counts) = 'object'),
  -- Failure class / HTTP status / SQLSTATE only; never messages or secrets.
  failure       jsonb check (failure is null or jsonb_typeof(failure) = 'object'),
  started_at    timestamptz not null default now(),
  finished_at   timestamptz,
  constraint lead_ingestion_runs_finished check ((status = 'running') = (finished_at is null)),
  constraint lead_ingestion_runs_failure check ((status = 'failed') = (failure is not null))
);

-- -----------------------------------------------------------------------------
-- Durable lead record: place identity, score and human review only.
-- -----------------------------------------------------------------------------
create table sales.leads (
  id                     uuid primary key default gen_random_uuid(),
  source                 sales.lead_source not null,
  place_id               text not null check (length(place_id) between 10 and 1024 and place_id ~ '^[A-Za-z0-9_-]+$'),
  -- Built from place_id by the pipeline (not copied from the API response).
  source_url             text not null check (source_url ~ '^https://'),
  score                  smallint not null check (score between 0 and 100),
  score_version          text not null check (score_version ~ '^[a-z0-9.-]+$'),
  -- Explainable factors: [{key, matched, points, max, detail}], no raw Places content.
  score_inputs           jsonb not null check (jsonb_typeof(score_inputs) = 'object'),
  review_status          sales.lead_review_status not null default 'pending_review',
  reviewed_by            text references sales.operators (operator_ref),
  reviewed_at            timestamptz,
  -- Fixed reason codes only: no free text survives on the durable row.
  review_reason          text check (review_reason in (
                           'good_fit', 'needs_more_info', 'not_a_gym', 'closed', 'duplicate', 'out_of_area',
                           'requested_no_contact', 'other')),
  first_ingestion_run_id uuid references sales.lead_ingestion_runs (id) on delete set null,
  last_ingestion_run_id  uuid references sales.lead_ingestion_runs (id) on delete set null,
  first_seen_at          timestamptz not null default now(),
  last_seen_at           timestamptz not null default now(),
  created_at             timestamptz not null default now(),
  updated_at             timestamptz not null default now(),
  constraint leads_source_place_unique unique (source, place_id),
  constraint leads_reviewed_has_reviewer check (
    review_status = 'pending_review' or (reviewed_by is not null and reviewed_at is not null)
  )
);
create index leads_review_score_idx on sales.leads (review_status, score desc);

-- -----------------------------------------------------------------------------
-- Short-lived cache of normalized Places content (policy-limited, purged).
-- -----------------------------------------------------------------------------
create table sales.lead_place_cache (
  lead_id            uuid primary key references sales.leads (id) on delete cascade,
  display_name       text not null check (length(display_name) between 1 and 200),
  name_key           text not null check (length(name_key) between 1 and 200),
  formatted_address  text check (formatted_address is null or length(formatted_address) <= 300),
  locality           text check (locality is null or length(locality) <= 100),
  country_code       text check (country_code ~ '^[A-Z]{2}$'),
  primary_type       text check (primary_type ~ '^[a-z_]{1,64}$'),
  business_status    text check (business_status in ('OPERATIONAL', 'CLOSED_TEMPORARILY', 'CLOSED_PERMANENTLY')),
  phone_e164         text check (phone_e164 ~ '^\+256[0-9]{9}$'),
  phone_kind         text check (phone_kind in ('mobile', 'landline')),
  website_url        text check (website_url ~ '^https?://'),
  content_hash       text not null check (content_hash ~ '^[0-9a-f]{64}$'),
  fetched_at         timestamptz not null,
  expires_at         timestamptz not null,
  constraint lead_place_cache_ttl check (expires_at > fetched_at and expires_at <= fetched_at + interval '30 days'),
  constraint lead_place_cache_phone_kind check ((phone_e164 is null) = (phone_kind is null))
);
create index lead_place_cache_expires_idx on sales.lead_place_cache (expires_at);

-- -----------------------------------------------------------------------------
-- Opt-out / deletion suppression list. Keyed by place_id only (exempt from the
-- Places caching restriction) so a rerun never re-creates a suppressed lead.
-- Written only by sales.request_lead_deletion() and the do_not_contact trigger.
-- -----------------------------------------------------------------------------
create table sales.lead_suppressions (
  id          uuid primary key default gen_random_uuid(),
  source      sales.lead_source not null,
  place_id    text not null check (length(place_id) between 10 and 1024 and place_id ~ '^[A-Za-z0-9_-]+$'),
  reason      text not null check (reason in ('opt_out', 'deletion_request', 'do_not_contact')),
  recorded_by text not null references sales.operators (operator_ref),
  created_at  timestamptz not null default now(),
  constraint lead_suppressions_unique unique (source, place_id)
);

-- -----------------------------------------------------------------------------
-- Append-only lead audit trail (mirrors public.audit_events conventions:
-- actor, action, target, result, redacted metadata, server-assigned time).
-- service_role can only READ it; rows are written by triggers and SECURITY
-- DEFINER functions, which derive the actor themselves.
-- -----------------------------------------------------------------------------
create table sales.lead_events (
  id               uuid primary key default gen_random_uuid(),
  actor_type       text not null check (actor_type in ('operator', 'service', 'system')),
  actor_ref        text check (actor_ref is null or length(actor_ref) <= 128),
  action           text not null check (action ~ '^[a-z_]+(\.[a-z_]+)+$'),
  lead_id          uuid,              -- no FK: history survives lead deletion
  place_id         text,
  ingestion_run_id uuid,
  result           text not null check (result in ('success', 'denied', 'error')),
  metadata         jsonb not null default '{}'::jsonb check (jsonb_typeof(metadata) = 'object'),
  occurred_at      timestamptz not null default now(),
  constraint lead_events_operator_ref check (actor_type <> 'operator' or actor_ref is not null)
);
create index lead_events_lead_time_idx on sales.lead_events (lead_id, occurred_at desc);
create index lead_events_run_idx on sales.lead_events (ingestion_run_id);

-- -----------------------------------------------------------------------------
-- Functions and triggers
-- -----------------------------------------------------------------------------

-- Review state machine (mirrored in src/domain/leads/review.ts).
create function sales.is_allowed_review_transition(p_from sales.lead_review_status, p_to sales.lead_review_status)
returns boolean
language sql immutable
set search_path = ''
as $$
  select (p_from::text, p_to::text) in (
    ('pending_review', 'approved'), ('pending_review', 'rejected'), ('pending_review', 'do_not_contact'),
    ('approved', 'pending_review'), ('approved', 'rejected'), ('approved', 'do_not_contact'),
    ('rejected', 'pending_review'), ('rejected', 'do_not_contact')
  )
$$;

create function sales.current_actor_type()
returns text
language sql stable
set search_path = ''
as $$
  select case when (select auth.role()) = 'service_role' then 'service' else 'system' end
$$;

create function sales.is_active_operator(p_ref text)
returns boolean
language sql stable security definer
set search_path = ''
as $$
  select exists (select 1 from sales.operators o where o.operator_ref = p_ref and o.active)
$$;

create function sales.write_lead_event(
  p_actor_type text, p_actor_ref text, p_action text, p_lead_id uuid, p_place_id text,
  p_run_id uuid, p_metadata jsonb, p_result text default 'success'
)
returns void
language sql security definer
set search_path = ''
as $$
  insert into sales.lead_events (actor_type, actor_ref, action, lead_id, place_id, ingestion_run_id, result, metadata)
  values (p_actor_type, p_actor_ref, p_action, p_lead_id, p_place_id, p_run_id, p_result, coalesce(p_metadata, '{}'::jsonb))
$$;

-- Server API: run-level events. The actor is always the calling service, and
-- only lead_ingestion.* actions are accepted, so the service key cannot forge
-- operator or lead events through this path.
create function sales.record_ingestion_event(p_run_id uuid, p_action text, p_result text, p_metadata jsonb)
returns void
language plpgsql security definer
set search_path = ''
as $$
begin
  if p_action !~ '^lead_ingestion\.[a-z_]+$' then
    raise exception 'only lead_ingestion.* events may be recorded here' using errcode = 'check_violation';
  end if;
  if not exists (select 1 from sales.lead_ingestion_runs r where r.id = p_run_id) then
    raise exception 'unknown ingestion run' using errcode = 'foreign_key_violation';
  end if;
  perform sales.write_lead_event(sales.current_actor_type(), null, p_action, null, null, p_run_id, p_metadata, p_result);
end
$$;

-- New leads always start unreviewed; identity columns never change; review
-- transitions follow the state machine and require an active operator.
create function sales.guard_lead_write()
returns trigger
language plpgsql security definer
set search_path = ''
as $$
begin
  if tg_op = 'INSERT' then
    if new.review_status <> 'pending_review' or new.reviewed_by is not null or new.reviewed_at is not null
       or new.review_reason is not null then
      raise exception 'new leads must start in pending_review without a reviewer' using errcode = 'check_violation';
    end if;
    return new;
  end if;

  if new.source is distinct from old.source or new.place_id is distinct from old.place_id
     or new.created_at is distinct from old.created_at or new.first_seen_at is distinct from old.first_seen_at
     or new.first_ingestion_run_id is distinct from old.first_ingestion_run_id then
    raise exception 'lead identity columns are immutable' using errcode = 'check_violation';
  end if;

  if new.review_status is distinct from old.review_status then
    if not sales.is_allowed_review_transition(old.review_status, new.review_status) then
      raise exception 'invalid lead review transition % -> %', old.review_status, new.review_status
        using errcode = 'check_violation';
    end if;
    if new.reviewed_by is null then
      raise exception 'a review status change requires reviewed_by' using errcode = 'check_violation';
    end if;
    if not sales.is_active_operator(new.reviewed_by) then
      raise exception 'reviewer is not an active sales operator' using errcode = 'insufficient_privilege';
    end if;
    new.reviewed_at := now();
  elsif new.reviewed_by is distinct from old.reviewed_by or new.reviewed_at is distinct from old.reviewed_at
        or new.review_reason is distinct from old.review_reason then
    raise exception 'reviewer fields change only together with review_status' using errcode = 'check_violation';
  end if;

  -- Touch updated_at only for material changes, so a rerun that merely
  -- re-observes a lead leaves it byte-identical apart from last_seen_*.
  if (to_jsonb(new) - array['last_seen_at', 'last_ingestion_run_id', 'updated_at'])
     is distinct from (to_jsonb(old) - array['last_seen_at', 'last_ingestion_run_id', 'updated_at']) then
    new.updated_at := now();
  else
    new.updated_at := old.updated_at;
  end if;
  return new;
end
$$;

-- Row audit for leads: identifiers, changed column names, score and review
-- from->to only. Never Places content.
create function sales.audit_lead_change()
returns trigger
language plpgsql security definer
set search_path = ''
as $$
declare
  v_changed text[];
begin
  if tg_op = 'INSERT' then
    perform sales.write_lead_event(sales.current_actor_type(), null, 'lead.created', new.id, new.place_id,
      new.first_ingestion_run_id,
      jsonb_build_object('score', new.score, 'score_version', new.score_version, 'review_status', new.review_status));
    return new;
  elsif tg_op = 'DELETE' then
    perform sales.write_lead_event(sales.current_actor_type(), null, 'lead.deleted', old.id, old.place_id, null,
      jsonb_build_object('review_status', old.review_status));
    return old;
  end if;

  if new.review_status is distinct from old.review_status then
    perform sales.write_lead_event('operator', new.reviewed_by, 'lead.review_changed', new.id, new.place_id, null,
      jsonb_build_object('review_status', jsonb_build_object('from', old.review_status, 'to', new.review_status),
                         'reason', new.review_reason));
    if new.review_status = 'do_not_contact' then
      insert into sales.lead_suppressions (source, place_id, reason, recorded_by)
      values (new.source, new.place_id, 'do_not_contact', new.reviewed_by)
      on conflict (source, place_id) do nothing;
    end if;
  end if;

  select coalesce(array_agg(n.key order by n.key), '{}') into v_changed
  from jsonb_each(to_jsonb(new)) n
  where n.key not in ('updated_at', 'last_seen_at', 'last_ingestion_run_id', 'review_status', 'reviewed_by',
                      'reviewed_at', 'review_reason')
    and n.value is distinct from (to_jsonb(old) -> n.key);
  if cardinality(v_changed) > 0 then
    perform sales.write_lead_event(sales.current_actor_type(), null, 'lead.updated', new.id, new.place_id,
      new.last_ingestion_run_id,
      jsonb_build_object('changed', to_jsonb(v_changed))
        || case when new.score is distinct from old.score
                then jsonb_build_object('score', jsonb_build_object('from', old.score, 'to', new.score))
                else '{}'::jsonb end);
  end if;
  return new;
end
$$;

create function sales.audit_suppression()
returns trigger
language plpgsql security definer
set search_path = ''
as $$
begin
  perform sales.write_lead_event('operator', new.recorded_by, 'lead.suppressed', null, new.place_id, null,
    jsonb_build_object('reason', new.reason));
  return new;
end
$$;

-- Server API: opt-out / erasure on behalf of an active operator. Suppresses
-- the place_id, records the request, deletes the lead (cache cascades).
create function sales.request_lead_deletion(p_place_id text, p_reason text, p_operator text)
returns boolean
language plpgsql security definer
set search_path = ''
as $$
declare
  v_deleted integer;
begin
  if not sales.is_active_operator(p_operator) then
    raise exception 'operator is not an active sales operator' using errcode = 'insufficient_privilege';
  end if;
  if p_reason not in ('opt_out', 'deletion_request') then
    raise exception 'invalid deletion reason' using errcode = 'check_violation';
  end if;
  insert into sales.lead_suppressions (source, place_id, reason, recorded_by)
  values ('google_places', p_place_id, p_reason, p_operator)
  on conflict (source, place_id) do nothing;
  perform sales.write_lead_event('operator', p_operator, 'lead.deletion_requested', null, p_place_id, null,
    jsonb_build_object('reason', p_reason));
  delete from sales.leads where source = 'google_places' and place_id = p_place_id;
  get diagnostics v_deleted = row_count;
  return v_deleted > 0;
end
$$;

create function sales.sanitize_lead_event()
returns trigger
language plpgsql security definer
set search_path = ''
as $$
begin
  new.metadata := private.redact_jsonb(coalesce(new.metadata, '{}'::jsonb));
  new.actor_ref := private.redact_text(new.actor_ref);
  new.occurred_at := now();
  return new;
end
$$;

create function sales.reject_lead_event_mutation()
returns trigger
language plpgsql
set search_path = ''
as $$
begin
  raise exception 'sales.lead_events is append-only' using errcode = 'insufficient_privilege';
end
$$;

-- Retention: delete every cached Places row whose expiry has passed.
-- Durable lead rows (place_id, score, review codes) are kept.
create function sales.purge_expired_place_cache(p_now timestamptz default now())
returns integer
language plpgsql security definer
set search_path = ''
as $$
declare
  v_count integer;
begin
  if p_now > now() + interval '1 day' then
    raise exception 'purge time may not be in the future' using errcode = 'invalid_parameter_value';
  end if;
  delete from sales.lead_place_cache where expires_at <= p_now;
  get diagnostics v_count = row_count;
  if v_count > 0 then
    perform sales.write_lead_event(sales.current_actor_type(), null, 'lead_cache.purged', null, null, null,
      jsonb_build_object('purged', v_count));
  end if;
  return v_count;
end
$$;

-- Daily purge via pg_cron when the extension is installed (Supabase: enable
-- pg_cron, then `select sales.schedule_cache_purge();` if this migration ran
-- first). Returns false, and schedules nothing, when pg_cron is absent.
create function sales.schedule_cache_purge(p_schedule text default '17 3 * * *')
returns boolean
language plpgsql security definer
set search_path = ''
as $$
begin
  if to_regprocedure('cron.schedule(text,text,text)') is null then
    raise notice 'pg_cron is not installed; sales.purge_expired_place_cache() is not scheduled';
    return false;
  end if;
  execute 'select cron.schedule($1, $2, $3)'
    using 'p1-purge-lead-place-cache', p_schedule, 'select sales.purge_expired_place_cache()';
  return true;
end
$$;

-- Live ingestion precondition: the daily purge job exists and is active.
create function sales.cache_purge_scheduled()
returns boolean
language plpgsql stable security definer
set search_path = ''
as $$
declare
  v_ok boolean;
begin
  if to_regclass('cron.job') is null then
    return false;
  end if;
  execute 'select exists (select 1 from cron.job where jobname = $1 and active)'
    into v_ok using 'p1-purge-lead-place-cache';
  return coalesce(v_ok, false);
end
$$;

create trigger leads_guard before insert or update on sales.leads
  for each row execute function sales.guard_lead_write();
create trigger leads_audit after insert or update or delete on sales.leads
  for each row execute function sales.audit_lead_change();
create trigger lead_suppressions_audit after insert on sales.lead_suppressions
  for each row execute function sales.audit_suppression();
create trigger lead_events_sanitize before insert on sales.lead_events
  for each row execute function sales.sanitize_lead_event();
create trigger lead_events_append_only before update or delete on sales.lead_events
  for each row execute function sales.reject_lead_event_mutation();
create trigger lead_events_no_truncate before truncate on sales.lead_events
  for each statement execute function sales.reject_lead_event_mutation();

-- -----------------------------------------------------------------------------
-- Privileges: default deny, service_role (server-only) gets exactly the DML
-- the pipeline needs. RLS is enabled with no policies as defense in depth for
-- any non-BYPASSRLS role that is ever granted access by mistake.
-- -----------------------------------------------------------------------------
alter table sales.operators           enable row level security;
alter table sales.lead_ingestion_runs enable row level security;
alter table sales.leads               enable row level security;
alter table sales.lead_place_cache    enable row level security;
alter table sales.lead_suppressions   enable row level security;
alter table sales.lead_events         enable row level security;

revoke all on all tables in schema sales from public, anon, authenticated, service_role;
revoke all on all functions in schema sales from public, anon, authenticated, service_role;
revoke all on type sales.lead_source, sales.lead_review_status from public;
grant usage on type sales.lead_source, sales.lead_review_status to service_role;

grant select on sales.operators, sales.lead_suppressions, sales.lead_events to service_role;
grant select, insert on sales.lead_ingestion_runs to service_role;
grant update (status, counts, failure, finished_at) on sales.lead_ingestion_runs to service_role;
grant select, insert on sales.leads to service_role;
grant update (source_url, score, score_version, score_inputs, last_seen_at, last_ingestion_run_id,
              review_status, reviewed_by, review_reason)
  on sales.leads to service_role;
grant select, insert, update, delete on sales.lead_place_cache to service_role;
grant execute on function
  sales.purge_expired_place_cache(timestamptz),
  sales.is_allowed_review_transition(sales.lead_review_status, sales.lead_review_status),
  sales.record_ingestion_event(uuid, text, text, jsonb),
  sales.request_lead_deletion(text, text, text),
  sales.cache_purge_scheduled()
  to service_role;
-- sales.schedule_cache_purge() stays owner-only (deployment step).

select sales.schedule_cache_purge();
