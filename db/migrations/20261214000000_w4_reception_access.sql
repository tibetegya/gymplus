-- =============================================================================
-- W4 reception access: reception desks, server-issued single-use QR challenges,
-- the atomic access decision, an append-only decision log and the minimal
-- realtime receptionist feed.
--
-- Backward compatible with W1/W2: no earlier table, policy, grant or function
-- is changed. New tables follow the W1 pattern (RLS on, explicit policies,
-- Supabase default privileges revoked and re-granted narrowly).
--
-- Security model (see docs/adr/0004-w4-reception-access.md):
--   * A challenge is minted by the server for one reception desk, shown as a
--     QR on the receptionist tablet, lives at most `ttl` seconds (<= 120), is
--     stored only as a SHA-256 digest, and is consumed by exactly one decision
--     (access_decisions.challenge_id is UNIQUE; consumption is a conditional
--     UPDATE under a row lock).
--   * The decision (tenant, membership, role, device, entitlement) is taken
--     inside private.access_check_in() in ONE transaction, with the W1
--     entitlement contract private.has_active_entitlement().
--   * The live member pass is never an input here: only a live challenge is.
-- =============================================================================

-- -----------------------------------------------------------------------------
-- Reception desks (the "gate"). A desk identifies where a challenge is shown;
-- it is never a credential by itself.
-- -----------------------------------------------------------------------------
create table public.reception_desks (
  id         uuid primary key default gen_random_uuid(),
  gym_id     uuid not null references public.gyms (id) on delete restrict,
  label      text not null check (length(btrim(label)) between 1 and 60),
  active     boolean not null default true,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  constraint reception_desks_gym_id_id unique (gym_id, id)
);

-- -----------------------------------------------------------------------------
-- Challenges (server-only). Only a digest of the nonce is stored.
-- -----------------------------------------------------------------------------
create table public.access_challenges (
  id          uuid primary key default gen_random_uuid(),
  gym_id      uuid not null,
  desk_id     uuid not null,
  nonce_hash  text not null unique check (nonce_hash ~ '^[A-Za-z0-9_-]{43}$'),
  issued_by   uuid references auth.users (id) on delete set null,
  issued_at   timestamptz not null default now(),
  expires_at  timestamptz not null,
  consumed_at timestamptz,
  constraint access_challenges_desk_fk foreign key (gym_id, desk_id)
    references public.reception_desks (gym_id, id) on delete restrict,
  constraint access_challenges_gym_id_id unique (gym_id, id),
  constraint access_challenges_ttl check (expires_at > issued_at and expires_at <= issued_at + interval '120 seconds')
);
create index access_challenges_desk_live_idx on public.access_challenges (desk_id, expires_at) where consumed_at is null;
create index access_challenges_expires_idx on public.access_challenges (expires_at);

-- -----------------------------------------------------------------------------
-- Decisions (append-only). One row per consumed challenge.
-- -----------------------------------------------------------------------------
create table public.access_decisions (
  id              uuid primary key default gen_random_uuid(),
  gym_id          uuid not null references public.gyms (id) on delete restrict,
  desk_id         uuid not null,
  challenge_id    uuid not null unique,
  membership_id   uuid,
  user_id         uuid not null,
  decision        text not null check (decision in ('granted', 'denied')),
  reason          text check (reason is null or reason in (
                    'tenant_mismatch', 'membership_inactive', 'role_not_eligible',
                    'no_device_presented', 'device_not_registered', 'device_pending_approval',
                    'device_revoked', 'device_mismatch', 'entitlement_expired', 'no_entitlement')),
  idempotency_key text not null check (idempotency_key ~ '^[A-Za-z0-9_-]{16,64}$'),
  decided_at      timestamptz not null default now(),
  constraint access_decisions_desk_fk foreign key (gym_id, desk_id)
    references public.reception_desks (gym_id, id) on delete restrict,
  constraint access_decisions_challenge_fk foreign key (gym_id, challenge_id)
    references public.access_challenges (gym_id, id) on delete restrict,
  constraint access_decisions_membership_fk foreign key (gym_id, membership_id)
    references public.gym_memberships (gym_id, id) on delete restrict,
  constraint access_decisions_idempotency unique (user_id, idempotency_key),
  constraint access_decisions_reason_matches check ((decision = 'granted') = (reason is null)),
  constraint access_decisions_granted_has_member check (decision <> 'granted' or membership_id is not null)
);
create index access_decisions_gym_time_idx on public.access_decisions (gym_id, decided_at desc);
create index access_decisions_membership_idx on public.access_decisions (membership_id, decided_at desc);
create index access_decisions_desk_idx on public.access_decisions (gym_id, desk_id);

-- -----------------------------------------------------------------------------
-- Receptionist feed (append-only). Minimum display data ONLY: no user or
-- membership id, no phone, no email, no device data.
-- -----------------------------------------------------------------------------
create table public.reception_events (
  id                     uuid primary key default gen_random_uuid(),
  gym_id                 uuid not null,
  desk_id                uuid not null,
  decision_id            uuid not null unique references public.access_decisions (id) on delete restrict,
  decision               text not null check (decision in ('granted', 'denied')),
  reason                 text,
  member_display_name    text check (member_display_name is null or length(member_display_name) <= 60),
  entitlement_expires_on date,
  occurred_at            timestamptz not null default now(),
  constraint reception_events_desk_fk foreign key (gym_id, desk_id)
    references public.reception_desks (gym_id, id) on delete restrict
);
create index reception_events_desk_time_idx on public.reception_events (gym_id, desk_id, occurred_at desc);

-- -----------------------------------------------------------------------------
-- Helpers
-- -----------------------------------------------------------------------------
-- "Grace Nakato Achieng" -> "Grace A." (first name + last initial).
create function private.reception_display_name(p_full_name text)
returns text
language sql immutable
set search_path = ''
as $$
  select case
    when p_full_name is null or btrim(p_full_name) = '' then null
    else left(
      split_part(btrim(p_full_name), ' ', 1)
      || case
           when position(' ' in btrim(p_full_name)) > 0
           then ' ' || upper(left(regexp_replace(btrim(p_full_name), '^.*\s', ''), 1)) || '.'
           else ''
         end,
      60)
  end
$$;

-- Device trust with the exact semantics of W2 deviceTrustState()
-- (src/server/onboarding/devices.ts); tests/db/access-decision.test.ts keeps
-- the two in step. Locks the membership's device rows so a concurrent
-- revocation cannot interleave with the decision.
create function private.access_device_state(p_membership_id uuid, p_device_hash text)
returns text
language plpgsql security definer
set search_path = ''
as $$
declare
  v_mine public.device_status;
  v_has_trusted boolean;
begin
  if p_device_hash is null then
    return 'no_device_presented';
  end if;
  perform 1 from public.device_registrations d where d.membership_id = p_membership_id for share;
  select d.status into v_mine
    from public.device_registrations d
   where d.membership_id = p_membership_id and d.device_key_hash = p_device_hash;
  if v_mine = 'trusted' then return 'trusted'; end if;
  if v_mine = 'pending' then return 'device_pending_approval'; end if;
  if v_mine = 'revoked' then return 'device_revoked'; end if;
  select exists (select 1 from public.device_registrations d
                  where d.membership_id = p_membership_id and d.status = 'trusted')
    into v_has_trusted;
  return case when v_has_trusted then 'device_mismatch' else 'device_not_registered' end;
end
$$;

-- -----------------------------------------------------------------------------
-- The access decision. Called by the server (service_role) only.
--
--   p_user_id        verified Supabase `sub` of the member
--   p_nonce_hash     digest of the scanned challenge
--   p_device_hash    digest of the presented device secret, or null
--   p_idempotency_key client retry key (unique per user)
--   p_requested_gym  gym the member app had selected (W2 slug header), or null
--
-- Outcomes:
--   status = 'decided'   a decision row was written (granted or denied); the
--                        challenge is consumed, an audit row and a reception
--                        event are written in the same transaction
--   status = 'replayed'  same user + idempotency key + challenge: the stored
--                        decision is returned; nothing new is written
--   status = 'rejected'  no decision row: invalid / expired / used challenge,
--                        or an idempotency key reused for another challenge.
--                        Audited as denied; no reception event.
-- -----------------------------------------------------------------------------
create function private.access_check_in(
  p_user_id uuid,
  p_nonce_hash text,
  p_device_hash text,
  p_idempotency_key text,
  p_requested_gym uuid default null,
  out status text,
  out decision_id uuid,
  out decision text,
  out reason text,
  out gym_id uuid,
  out membership_id uuid,
  out display_name text,
  out entitlement_expires_on date,
  out decided_at timestamptz
)
language plpgsql security definer
set search_path = ''
as $$
declare
  v_challenge public.access_challenges%rowtype;
  v_prior public.access_decisions%rowtype;
  v_member record;
  v_device text;
  v_full_name text;
  v_today date := current_date;
begin
  if p_user_id is null or p_idempotency_key is null or p_idempotency_key !~ '^[A-Za-z0-9_-]{16,64}$' then
    raise exception 'invalid check-in input' using errcode = 'invalid_parameter_value';
  end if;

  -- Serialise this user's check-ins so idempotent retries see each other.
  perform pg_advisory_xact_lock(hashtextextended('access_check_in:' || p_user_id::text, 0));

  select c.* into v_challenge from public.access_challenges c where c.nonce_hash = p_nonce_hash for update;

  -- Idempotent retry: same key -> same answer, never a second decision.
  select d.* into v_prior from public.access_decisions d
   where d.user_id = p_user_id and d.idempotency_key = p_idempotency_key;
  if found then
    if v_challenge.id is not null and v_prior.challenge_id = v_challenge.id then
      status := 'replayed';
      decision_id := v_prior.id; decision := v_prior.decision; reason := v_prior.reason;
      gym_id := v_prior.gym_id; membership_id := v_prior.membership_id; decided_at := v_prior.decided_at;
      select e.member_display_name, e.entitlement_expires_on into display_name, entitlement_expires_on
        from public.reception_events e where e.decision_id = v_prior.id;
      return;
    end if;
    status := 'rejected'; reason := 'idempotency_key_reused'; gym_id := v_challenge.gym_id;
    perform private.write_audit(v_challenge.gym_id, 'access.check_in', 'denied', 'access_challenges', v_challenge.id,
                                '{}'::jsonb, reason, p_user_id);
    return;
  end if;

  if v_challenge.id is null then
    status := 'rejected'; reason := 'invalid_challenge';
    perform private.write_audit(null, 'access.check_in', 'denied', null, null, '{}'::jsonb, reason, p_user_id);
    return;
  end if;
  gym_id := v_challenge.gym_id;
  if v_challenge.consumed_at is not null then
    status := 'rejected'; reason := 'challenge_used';
    perform private.write_audit(v_challenge.gym_id, 'access.check_in', 'denied', 'access_challenges', v_challenge.id,
                                '{}'::jsonb, reason, p_user_id);
    return;
  end if;
  if v_challenge.expires_at <= clock_timestamp() then
    status := 'rejected'; reason := 'challenge_expired';
    perform private.write_audit(v_challenge.gym_id, 'access.check_in', 'denied', 'access_challenges', v_challenge.id,
                                '{}'::jsonb, reason, p_user_id);
    return;
  end if;

  -- From here on the challenge is consumed by exactly one decision.
  update public.access_challenges c set consumed_at = clock_timestamp() where c.id = v_challenge.id;

  select m.id, m.role, m.status, m.starts_on, m.ends_on into v_member
    from public.gym_memberships m
   where m.gym_id = v_challenge.gym_id and m.user_id = p_user_id
   for share;

  if v_member.id is null
     or (p_requested_gym is not null and p_requested_gym <> v_challenge.gym_id) then
    -- Another tenant's member (or a member whose app selected another gym).
    -- The receptionist learns nothing about who it was.
    reason := 'tenant_mismatch';
  else
    membership_id := v_member.id;
    select p.full_name into v_full_name from public.profiles p where p.id = p_user_id;
    display_name := private.reception_display_name(v_full_name);
    -- Renewal help: the latest end date of a plan that granted or used to
    -- grant access. Cancelled, suspended and pending plans never count.
    select max(s.expires_on) into entitlement_expires_on
      from public.subscriptions s
     where s.membership_id = v_member.id and s.starts_on <= v_today
       and s.status in ('active', 'grace', 'expired');

    if v_member.status <> 'active' or v_member.starts_on > v_today
       or (v_member.ends_on is not null and v_member.ends_on < v_today) then
      reason := 'membership_inactive';
    elsif v_member.role <> 'member' then
      reason := 'role_not_eligible';
    else
      v_device := private.access_device_state(v_member.id, p_device_hash);
      if v_device <> 'trusted' then
        reason := v_device;
      elsif not private.has_active_entitlement(v_member.id, v_today) then
        reason := case
          when exists (select 1 from public.subscriptions s
                        where s.membership_id = v_member.id
                          and (s.status = 'expired' or (s.expires_on is not null and s.expires_on < v_today)))
          then 'entitlement_expired'
          else 'no_entitlement'
        end;
      end if;
    end if;
  end if;

  decision := case when reason is null then 'granted' else 'denied' end;
  status := 'decided';

  insert into public.access_decisions
    (gym_id, desk_id, challenge_id, membership_id, user_id, decision, reason, idempotency_key)
  values
    (v_challenge.gym_id, v_challenge.desk_id, v_challenge.id, membership_id, p_user_id, decision, reason, p_idempotency_key)
  returning id, access_decisions.decided_at into decision_id, decided_at;

  if reason = 'tenant_mismatch' then
    display_name := null; entitlement_expires_on := null; membership_id := null;
  elsif v_member.status = 'invited' then
    -- W1: a pending invitation never exposes the invitee's profile to staff.
    display_name := null; entitlement_expires_on := null;
  end if;

  insert into public.reception_events
    (gym_id, desk_id, decision_id, decision, reason, member_display_name, entitlement_expires_on, occurred_at)
  values
    (v_challenge.gym_id, v_challenge.desk_id, decision_id, decision, reason, display_name, entitlement_expires_on, decided_at);

  perform private.write_audit(
    v_challenge.gym_id, 'access.check_in',
    case when decision = 'granted' then 'success' else 'denied' end::public.audit_result,
    'access_decisions', decision_id,
    jsonb_build_object('desk_id', v_challenge.desk_id, 'decision', decision),
    reason, p_user_id);
end
$$;

-- Issues a challenge for a desk and retires every older live challenge of that
-- desk, so at most one QR per desk is ever accepted. `c` runs as service_role;
-- the server has already checked the staff role and trusted device.
create function private.access_issue_challenge(
  p_gym_id uuid, p_desk_id uuid, p_nonce_hash text, p_ttl_seconds integer, p_issued_by uuid,
  out challenge_id uuid, out expires_at timestamptz
)
language plpgsql security definer
set search_path = ''
as $$
declare
  v_now timestamptz := clock_timestamp();
begin
  if p_ttl_seconds < 5 or p_ttl_seconds > 120 then
    raise exception 'invalid challenge ttl' using errcode = 'invalid_parameter_value';
  end if;
  -- FOR NO KEY UPDATE (not FOR UPDATE): it still serialises issuers on a desk,
  -- but does not conflict with the FOR KEY SHARE that a concurrent check-in's
  -- desk foreign keys take while it holds the challenge row. FOR UPDATE here
  -- formed a lock cycle (challenge -> desk vs desk -> challenge) and 40P01.
  perform 1 from public.reception_desks d where d.id = p_desk_id and d.gym_id = p_gym_id and d.active for no key update;
  if not found then
    raise exception 'desk not found' using errcode = 'no_data_found';
  end if;
  update public.access_challenges c
     set expires_at = greatest(c.issued_at + interval '1 microsecond', least(c.expires_at, v_now))
   where c.desk_id = p_desk_id and c.consumed_at is null and c.expires_at > v_now;
  insert into public.access_challenges (gym_id, desk_id, nonce_hash, issued_by, issued_at, expires_at)
  values (p_gym_id, p_desk_id, p_nonce_hash, p_issued_by, v_now, v_now + make_interval(secs => p_ttl_seconds))
  returning id, access_challenges.expires_at into challenge_id, expires_at;
  -- Housekeeping: unconsumed challenges older than a day carry no history.
  if random() < 0.02 then
    delete from public.access_challenges c
     where c.consumed_at is null and c.expires_at < v_now - interval '1 day'
       and not exists (select 1 from public.access_decisions d where d.challenge_id = c.id);
  end if;
end
$$;

-- -----------------------------------------------------------------------------
-- Triggers
-- -----------------------------------------------------------------------------
-- Challenges: identity immutable; consumed once; expiry may only move earlier.
create function private.guard_access_challenge_change()
returns trigger
language plpgsql
set search_path = ''
as $$
begin
  if new.id is distinct from old.id or new.gym_id is distinct from old.gym_id or new.desk_id is distinct from old.desk_id
     or new.nonce_hash is distinct from old.nonce_hash or new.issued_by is distinct from old.issued_by
     or new.issued_at is distinct from old.issued_at then
    raise exception 'access challenge identity is immutable' using errcode = 'check_violation';
  end if;
  if old.consumed_at is not null and new.consumed_at is distinct from old.consumed_at then
    raise exception 'access challenge already consumed' using errcode = 'check_violation';
  end if;
  if new.expires_at > old.expires_at then
    raise exception 'access challenge expiry cannot be extended' using errcode = 'check_violation';
  end if;
  return new;
end
$$;

-- Realtime signal for self-hosted listeners: ids only, never display data.
-- (Supabase Realtime clients use postgres_changes on reception_events instead,
-- which re-checks the subscriber's RLS and column privileges per row.)
create function private.notify_reception_event()
returns trigger
language plpgsql
set search_path = ''
as $$
begin
  perform pg_notify('gymplus_reception',
                    json_build_object('id', new.id, 'gym_id', new.gym_id, 'desk_id', new.desk_id)::text);
  return new;
end
$$;

create trigger reception_desks_touch before update on public.reception_desks
  for each row execute function private.touch_updated_at();
create trigger reception_desks_immutable before update on public.reception_desks
  for each row execute function private.guard_immutable_keys();
create trigger reception_desks_audit after insert or update on public.reception_desks
  for each row execute function private.audit_row_change('reception_desk');

create trigger access_challenges_guard before update on public.access_challenges
  for each row execute function private.guard_access_challenge_change();

create trigger access_decisions_append_only before update or delete on public.access_decisions
  for each row execute function private.reject_mutation();
create trigger access_decisions_no_truncate before truncate on public.access_decisions
  for each statement execute function private.reject_mutation();
create trigger reception_events_append_only before update or delete on public.reception_events
  for each row execute function private.reject_mutation();
create trigger reception_events_no_truncate before truncate on public.reception_events
  for each statement execute function private.reject_mutation();
create trigger reception_events_notify after insert on public.reception_events
  for each row execute function private.notify_reception_event();

-- -----------------------------------------------------------------------------
-- Row-level security
-- -----------------------------------------------------------------------------
alter table public.reception_desks   enable row level security;
alter table public.access_challenges enable row level security; -- no client policies: server-only
alter table public.access_decisions  enable row level security;
alter table public.reception_events  enable row level security;

create policy reception_desks_select_staff on public.reception_desks
  for select to authenticated
  using (private.has_gym_role(gym_id, array['owner', 'admin', 'staff']::public.gym_role[]));

-- A member sees their own decisions; owners/admins see their gym's log.
-- Front-desk staff use reception_events (minimal data) instead.
create policy access_decisions_select on public.access_decisions
  for select to authenticated
  using (
    membership_id in (select private.my_membership_ids())
    or private.has_gym_role(gym_id, array['owner', 'admin']::public.gym_role[])
  );

-- The receptionist tablet's feed (and its Supabase Realtime subscription).
create policy reception_events_select_staff on public.reception_events
  for select to authenticated
  using (private.has_gym_role(gym_id, array['owner', 'admin', 'staff']::public.gym_role[]));

-- -----------------------------------------------------------------------------
-- Privileges
-- -----------------------------------------------------------------------------
revoke all on public.reception_desks, public.access_challenges, public.access_decisions, public.reception_events
  from public, anon, authenticated, service_role;

grant select (id, gym_id, label, active, created_at) on public.reception_desks to authenticated;
grant select (id, gym_id, desk_id, membership_id, decision, reason, decided_at) on public.access_decisions to authenticated;
grant select (id, gym_id, desk_id, decision, reason, member_display_name, entitlement_expires_on, occurred_at)
  on public.reception_events to authenticated;

grant select, insert, update on public.reception_desks to service_role;
grant select on public.access_challenges, public.access_decisions, public.reception_events to service_role;

revoke all on function
  private.reception_display_name(text),
  private.access_device_state(uuid, text),
  private.access_check_in(uuid, text, text, text, uuid),
  private.access_issue_challenge(uuid, uuid, text, integer, uuid),
  private.guard_access_challenge_change(),
  private.notify_reception_event()
  from public, anon, authenticated, service_role;
grant execute on function
  private.access_check_in(uuid, text, text, text, uuid),
  private.access_issue_challenge(uuid, uuid, text, integer, uuid)
  to service_role;

-- Supabase Realtime: stream receptionist events through postgres_changes,
-- which applies reception_events_select_staff and the column grants above to
-- every subscriber. The publication exists on Supabase (and in the test shim).
do $$
begin
  if exists (select 1 from pg_publication where pubname = 'supabase_realtime') then
    alter publication supabase_realtime add table public.reception_events;
  end if;
end
$$;
