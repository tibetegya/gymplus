-- =============================================================================
-- W3 workout log: append-only, client-generated workout events with
-- deterministic idempotency keys, reconciled by the server.
--
-- Backward compatible with W1/W2: no existing table, policy, grant or function
-- is changed. Follows the W1 pattern: tenant columns + composite FK to the
-- membership, RLS on, Supabase default privileges revoked and re-granted
-- narrowly. Clients have NO write path: events are ingested only by the W3
-- server (service_role) after it resolves the caller's tenant scope and
-- re-verifies each idempotency key. No new public functions.
-- =============================================================================

create type public.workout_event_type as enum ('session_started', 'set_logged', 'set_corrected', 'set_voided', 'session_finished');

create table public.workout_events (
  id               uuid primary key default gen_random_uuid(),
  gym_id           uuid not null,
  membership_id    uuid not null,
  -- Client-generated, fixed at log time; identifies the event across retries.
  event_id         uuid not null,
  -- 'wk1_' + base64url(SHA-256(canonical {gym selector, event})), recomputed by the server.
  idempotency_key  text not null check (idempotency_key ~ '^wk1_[A-Za-z0-9_-]{43}$'),
  event_type       public.workout_event_type not null,
  session_id       uuid not null,
  occurred_at      timestamptz not null,
  client_seq       bigint not null check (client_seq >= 0),
  data             jsonb not null check (jsonb_typeof(data) = 'object' and pg_column_size(data) <= 2048),
  -- Gap-free per-membership receive order; the pull cursor. Never global, so it
  -- reveals nothing about other tenants' activity.
  member_seq       bigint not null check (member_seq > 0),
  received_at      timestamptz not null default now(),
  constraint workout_events_membership_fk foreign key (gym_id, membership_id)
    references public.gym_memberships (gym_id, id) on delete restrict,
  -- At most once per member, whatever the number of retries or devices.
  constraint workout_events_event_once unique (membership_id, event_id),
  constraint workout_events_key_once unique (membership_id, idempotency_key),
  constraint workout_events_member_seq unique (membership_id, member_seq)
);
create index workout_events_gym_idx on public.workout_events (gym_id, received_at desc);
create index workout_events_session_idx on public.workout_events (membership_id, session_id);

-- Append-only for everyone (reuses the W2 helper). Corrections and voids are new events.
create trigger workout_events_append_only before update or delete on public.workout_events
  for each row execute function private.reject_mutation();

-- Owner decision (W3): not row-audited with the generic W1 audit_row_change
-- trigger: one audit row per logged set would swamp audit_events.
-- The server audits denials and conflicts instead (workout.sync_denied,
-- workout.event_conflict); the event rows themselves are an immutable ledger.

alter table public.workout_events enable row level security;

-- Owner decision (W3): workout sync is gated on an ACTIVE gym membership only
-- (not on subscription/entitlement state). Reads follow the same rule: a
-- member reads their own log while their membership is active (any role);
-- after it is suspended or ended the rows are retained (append-only, FK
-- restrict) but no longer served, and become visible again on reactivation.
-- Active trainers, owners and admins of the gym may read it for coaching.
-- Front-desk staff may not.
create policy workout_events_select on public.workout_events
  for select to authenticated
  using (
    membership_id in (select private.my_active_membership_ids())
    or private.has_gym_role(gym_id, array['owner', 'admin', 'trainer']::public.gym_role[])
  );

revoke all on public.workout_events from public, anon, authenticated, service_role;
grant select on public.workout_events to authenticated;
grant select, insert on public.workout_events to service_role;
