-- =============================================================================
-- W5 pilot hardening: aggregate pilot metrics, operational retention, and
-- member personal-data erasure.
--
-- Backward compatible with W1-W4. Only one existing object changes: the
-- reception_events append-only trigger is replaced by a guard that still
-- rejects every UPDATE/DELETE, except the single erasure path below. That
-- path may only blank member_display_name, and only inside
-- private.erase_member_personal_data(). No existing table, policy, grant or
-- public function changes. One new table, private.erasure_tombstones, records
-- each erased account (auth uuid + ticket ref only) so a join cannot recreate
-- access for an erased person. Every new function is in the non-exposed
-- private schema, has search_path = '', and is executable by service_role only.
-- =============================================================================

-- -----------------------------------------------------------------------------
-- 1. Pilot metrics (aggregates only: counts, rates, percentiles; no ids, names,
--    phones or device data). Answers the agreed pilot success measures for one
--    gym over [p_from, p_to). Runtime-only signals (sync duplicates, HTTP
--    latency) come from the structured log stream; see src/server/observability.ts.
-- -----------------------------------------------------------------------------
create function private.pilot_metrics(p_gym_id uuid, p_from timestamptz, p_to timestamptz)
returns jsonb
language plpgsql stable security definer
set search_path = ''
as $$
declare
  v_onboarding jsonb;
  v_check_ins jsonb;
  v_reasons jsonb;
  v_desk jsonb;
  v_workouts jsonb;
  v_devices jsonb;
begin
  if p_gym_id is null or p_from is null or p_to is null or p_to <= p_from then
    raise exception 'invalid metrics window' using errcode = 'invalid_parameter_value';
  end if;
  if p_to - p_from > interval '400 days' then
    raise exception 'metrics window too long (max 400 days)' using errcode = 'invalid_parameter_value';
  end if;

  -- Onboarding completion: members who joined in the window (QR, directory or
  -- accepted invitation) and how many of them reached a trusted device and a
  -- first granted check-in by the end of the window.
  with joined as (
    select distinct a.actor_user_id as user_id
      from public.audit_events a
     where a.gym_id = p_gym_id
       and a.action = 'onboarding.joined'
       and a.result = 'success'
       and a.metadata ->> 'outcome' in ('joined', 'invitation_accepted')
       and a.occurred_at >= p_from and a.occurred_at < p_to
  ), joined_m as (
    select m.id
      from public.gym_memberships m
      join joined j on j.user_id = m.user_id
     where m.gym_id = p_gym_id
  )
  select jsonb_build_object(
           'joined', (select count(*) from joined_m),
           'with_trusted_device', (
             select count(*) from joined_m jm
              where exists (select 1 from public.device_registrations d
                             where d.membership_id = jm.id and d.trusted_at is not null and d.trusted_at < p_to)),
           'with_first_check_in', (
             select count(*) from joined_m jm
              where exists (select 1 from public.access_decisions ad
                             where ad.membership_id = jm.id and ad.decision = 'granted' and ad.decided_at < p_to)),
           'join_denied', (
             select count(*) from public.audit_events a
              where a.gym_id = p_gym_id and a.action in ('onboarding.join_denied', 'join_token.rejected')
                and a.occurred_at >= p_from and a.occurred_at < p_to))
    into v_onboarding;

  -- Check-ins: valid vs denied, by reason, plus distinct members admitted.
  select jsonb_build_object(
           'granted', count(*) filter (where d.decision = 'granted'),
           'denied', count(*) filter (where d.decision = 'denied'),
           'members_admitted', count(distinct d.membership_id) filter (where d.decision = 'granted'),
           -- QR shown -> decision recorded: how long a member spends at the desk scanning.
           -- (Clamped at 0: issued_at is clock time, decided_at is transaction time.)
           'scan_to_decision_seconds_p50',
             round((percentile_cont(0.5) within group (order by greatest(0, extract(epoch from d.decided_at - c.issued_at))))::numeric, 2),
           'scan_to_decision_seconds_p90',
             round((percentile_cont(0.9) within group (order by greatest(0, extract(epoch from d.decided_at - c.issued_at))))::numeric, 2))
    into v_check_ins
    from public.access_decisions d
    join public.access_challenges c on c.id = d.challenge_id
   where d.gym_id = p_gym_id and d.decided_at >= p_from and d.decided_at < p_to;

  select coalesce(jsonb_object_agg(r.reason, r.n), '{}'::jsonb)
    into v_reasons
    from (select d.reason, count(*) as n
            from public.access_decisions d
           where d.gym_id = p_gym_id and d.decision = 'denied'
             and d.decided_at >= p_from and d.decided_at < p_to
           group by d.reason) r;

  -- Receptionist time per check-in: gap between consecutive decisions at the
  -- same desk, counted only inside a queue (gap under 5 minutes).
  with gaps as (
    select extract(epoch from d.decided_at - lag(d.decided_at) over (partition by d.desk_id order by d.decided_at)) as gap
      from public.access_decisions d
     where d.gym_id = p_gym_id and d.decided_at >= p_from and d.decided_at < p_to
  )
  select jsonb_build_object(
           'queued_check_ins', count(*),
           'seconds_per_check_in_p50', round((percentile_cont(0.5) within group (order by gap))::numeric, 2),
           'seconds_per_check_in_p90', round((percentile_cont(0.9) within group (order by gap))::numeric, 2))
    into v_desk
    from gaps where gap is not null and gap < 300;

  select jsonb_build_object(
           'events_stored', (select count(*) from public.workout_events w
                              where w.gym_id = p_gym_id and w.received_at >= p_from and w.received_at < p_to),
           'members_syncing', (select count(distinct w.membership_id) from public.workout_events w
                                where w.gym_id = p_gym_id and w.received_at >= p_from and w.received_at < p_to),
           'sessions', (select count(*) from public.workout_events w
                         where w.gym_id = p_gym_id and w.event_type = 'session_started'
                           and w.received_at >= p_from and w.received_at < p_to),
           'event_conflicts', (select count(*) from public.audit_events a
                                where a.gym_id = p_gym_id and a.action = 'workout.event_conflict'
                                  and a.occurred_at >= p_from and a.occurred_at < p_to),
           'sync_denied', (select count(*) from public.audit_events a
                            where a.gym_id = p_gym_id and a.action = 'workout.sync_denied'
                              and a.occurred_at >= p_from and a.occurred_at < p_to))
    into v_workouts;

  select jsonb_build_object(
           'self_service_replacements', count(*) filter (where s.method = 'self_service'),
           'staff_recoveries', count(*) filter (where s.method = 'staff_recovery'),
           'over_limit_overrides', count(*) filter (where s.over_limit))
    into v_devices
    from public.device_switches s
   where s.gym_id = p_gym_id and s.created_at >= p_from and s.created_at < p_to;

  return jsonb_build_object(
    'window', jsonb_build_object('from', p_from, 'to', p_to),
    'onboarding', v_onboarding,
    'check_ins', v_check_ins || jsonb_build_object('denied_by_reason', v_reasons),
    'desk', v_desk,
    'workouts', v_workouts,
    'devices', v_devices);
end
$$;

-- -----------------------------------------------------------------------------
-- 2. Operational retention. Removes only short-lived server state that is
--    never evidence: expired rate-limit windows, expired pairing codes, and
--    expired QR challenges that were never consumed (a tablet issues one every
--    ~20 s, about 4,300 per desk per day). Consumed challenges back an
--    access_decision (FK restrict) and are kept with it. Ledgers (audit_events,
--    access_decisions, reception_events, device_switches, workout_events) are
--    never purged here.
-- -----------------------------------------------------------------------------
create function private.purge_operational_state(p_now timestamptz default now())
returns jsonb
language plpgsql security definer
set search_path = ''
as $$
declare
  v_rate integer;
  v_pairings integer;
  v_challenges integer;
begin
  -- Longest rate-limit window in use is 1 hour; keep a day for diagnosis.
  delete from private.rate_limit_counters where window_start < p_now - interval '1 day';
  get diagnostics v_rate = row_count;

  delete from public.device_pairings where expires_at < p_now - interval '1 day';
  get diagnostics v_pairings = row_count;

  delete from public.access_challenges c
   where c.consumed_at is null
     and c.expires_at < p_now - interval '1 day'
     and not exists (select 1 from public.access_decisions d where d.challenge_id = c.id);
  get diagnostics v_challenges = row_count;

  return jsonb_build_object(
    'rate_limit_counters', v_rate,
    'device_pairings', v_pairings,
    'access_challenges', v_challenges);
end
$$;

-- -----------------------------------------------------------------------------
-- 3. Member personal-data erasure (runbook: docs/runbooks/OPERATIONS.md §7).
--    Ledgers stay (append-only, FK restrict) but stop identifying the person:
--      * profiles.full_name / phone_e164 -> null
--      * every membership of the user -> ended (access stops immediately)
--      * live entitlements -> cancelled; devices -> revoked, labels cleared;
--        pairing codes deleted
--      * receptionist feed rows -> member_display_name null
--    Kept: pseudonymous ids in audit/access/workout ledgers and financial
--    records. The Supabase Auth identity (email/phone) is removed separately
--    through the Auth admin API. p_request_ref is a ticket reference, never a
--    name or phone (format enforced).
-- -----------------------------------------------------------------------------
create function private.guard_reception_event_change()
returns trigger
language plpgsql
set search_path = ''
as $$
begin
  if tg_op = 'UPDATE'
     and current_setting('gymplus.erasure', true) = 'on'
     and new.member_display_name is null
     and (to_jsonb(new) - 'member_display_name') = (to_jsonb(old) - 'member_display_name') then
    return new;
  end if;
  raise exception '% is append-only', tg_table_name using errcode = 'insufficient_privilege';
end
$$;

drop trigger reception_events_append_only on public.reception_events;
create trigger reception_events_append_only before update or delete on public.reception_events
  for each row execute function private.guard_reception_event_change();

-- Erasure tombstones: one row per erased account. Holds no PII (the auth uuid
-- is the pseudonymous key the erasure must keep honouring, plus the ticket
-- ref). Written only by erase_member_personal_data(); read by lock_member().
-- A restore from an older backup loses newer rows, which is why the ops CLI
-- also appends every erasure to an off-database ledger and the restore
-- runbook replays it (OPERATIONS.md §6, `npm run ops -- erasures replay`).
create table private.erasure_tombstones (
  user_id uuid primary key,
  request_ref text not null check (request_ref ~ '^[A-Za-z0-9._-]{3,64}$'),
  erased_at timestamptz not null default now()
);
alter table private.erasure_tombstones enable row level security;
revoke all on table private.erasure_tombstones from public, anon, authenticated, service_role;

-- Per-member advisory lock shared by erasure and join. Whichever transaction
-- takes it second sees the first one's committed result: a join that waits
-- behind an erasure is refused (the tombstone is visible), and an erasure that
-- waits behind a join ends the membership that join created. Returns true
-- when the member has been erased. Transaction-scoped; call it first.
create function private.lock_member(p_user_id uuid)
returns boolean
language plpgsql volatile security definer
set search_path = ''
as $$
begin
  if p_user_id is null then
    raise exception 'user id required' using errcode = 'invalid_parameter_value';
  end if;
  perform pg_advisory_xact_lock(hashtextextended('gymplus.member:' || p_user_id::text, 0));
  return exists (select 1 from private.erasure_tombstones t where t.user_id = p_user_id);
end
$$;

create function private.erase_member_personal_data(p_user_id uuid, p_request_ref text)
returns jsonb
language plpgsql security definer
set search_path = ''
as $$
declare
  v_memberships integer;
  v_entitlements integer;
  v_devices integer;
  v_pairings integer;
  v_events integer;
  v_profile integer;
  v_gym uuid;
begin
  if p_user_id is null then
    raise exception 'user id required' using errcode = 'invalid_parameter_value';
  end if;
  if p_request_ref is null or p_request_ref !~ '^[A-Za-z0-9._-]{3,64}$' then
    raise exception 'request reference must be a ticket id (3-64 chars: letters, digits, . _ -)'
      using errcode = 'invalid_parameter_value';
  end if;

  -- Serialise with concurrent joins (shared advisory lock: a join that commits
  -- first is seen and ended below; one that waits sees the tombstone), and with
  -- device calls and check-ins of this user (membership row locks).
  perform private.lock_member(p_user_id);
  insert into private.erasure_tombstones (user_id, request_ref) values (p_user_id, p_request_ref)
  on conflict (user_id) do nothing;
  perform 1 from public.gym_memberships m where m.user_id = p_user_id for update;

  update public.gym_memberships m
     set status = 'ended', ends_on = greatest(m.starts_on, current_date)
   where m.user_id = p_user_id and m.status <> 'ended';
  get diagnostics v_memberships = row_count;

  update public.subscriptions s
     set status = 'cancelled'
    from public.gym_memberships m
   where m.id = s.membership_id and m.user_id = p_user_id and s.status <> 'cancelled';
  get diagnostics v_entitlements = row_count;

  delete from public.device_pairings p
   using public.gym_memberships m
   where m.id = p.membership_id and m.user_id = p_user_id;
  get diagnostics v_pairings = row_count;

  update public.device_registrations d
     set status = case when d.status = 'revoked' then d.status else 'revoked'::public.device_status end,
         label = null
    from public.gym_memberships m
   where m.id = d.membership_id and m.user_id = p_user_id
     and (d.status <> 'revoked' or d.label is not null);
  get diagnostics v_devices = row_count;

  perform set_config('gymplus.erasure', 'on', true);
  update public.reception_events e
     set member_display_name = null
    from public.access_decisions a
   where a.id = e.decision_id and a.user_id = p_user_id and e.member_display_name is not null;
  get diagnostics v_events = row_count;
  perform set_config('gymplus.erasure', 'off', true);

  update public.profiles p set full_name = null, phone_e164 = null where p.id = p_user_id;
  get diagnostics v_profile = row_count;

  -- One audit row per gym the person belonged to (counts only, no PII).
  for v_gym in select distinct m.gym_id from public.gym_memberships m where m.user_id = p_user_id loop
    perform private.write_audit(
      v_gym, 'privacy.member_erased', 'success', 'profiles', p_user_id,
      jsonb_build_object('request_ref', p_request_ref), null, null);
  end loop;

  return jsonb_build_object(
    'memberships_ended', v_memberships,
    'entitlements_cancelled', v_entitlements,
    'devices_revoked_or_cleared', v_devices,
    'pairings_deleted', v_pairings,
    'reception_events_blanked', v_events,
    'profile_cleared', v_profile > 0);
end
$$;

-- Read-only erasure check for the ops CLI and the restore runbook: what, if
-- anything, of an erased member is still present or usable. Counts and
-- booleans only. All-zero/false with tombstoned = true means the erasure holds.
create function private.erasure_status(p_user_id uuid)
returns jsonb
language sql stable security definer
set search_path = ''
as $$
  select jsonb_build_object(
    'tombstoned', exists (select 1 from private.erasure_tombstones t where t.user_id = p_user_id),
    'profile_pii', exists (select 1 from public.profiles p
                            where p.id = p_user_id and (p.full_name is not null or p.phone_e164 is not null)),
    'open_memberships', (select count(*) from public.gym_memberships m
                          where m.user_id = p_user_id and m.status <> 'ended'),
    'live_entitlements', (select count(*) from public.subscriptions s join public.gym_memberships m on m.id = s.membership_id
                           where m.user_id = p_user_id and s.status <> 'cancelled'),
    'usable_devices', (select count(*) from public.device_registrations d join public.gym_memberships m on m.id = d.membership_id
                        where m.user_id = p_user_id and (d.status <> 'revoked' or d.label is not null)),
    'pairings', (select count(*) from public.device_pairings x join public.gym_memberships m on m.id = x.membership_id
                  where m.user_id = p_user_id),
    'reception_display_names', (select count(*) from public.reception_events e join public.access_decisions a on a.id = e.decision_id
                                 where a.user_id = p_user_id and e.member_display_name is not null))
$$;

-- -----------------------------------------------------------------------------
-- Privileges: service_role only (the server and the ops scripts).
-- -----------------------------------------------------------------------------
revoke all on function
  private.pilot_metrics(uuid, timestamptz, timestamptz),
  private.purge_operational_state(timestamptz),
  private.guard_reception_event_change(),
  private.lock_member(uuid),
  private.erase_member_personal_data(uuid, text),
  private.erasure_status(uuid)
  from public, anon, authenticated, service_role;
grant execute on function
  private.pilot_metrics(uuid, timestamptz, timestamptz),
  private.purge_operational_state(timestamptz),
  private.lock_member(uuid),
  private.erase_member_personal_data(uuid, text),
  private.erasure_status(uuid)
  to service_role;
