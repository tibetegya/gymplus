-- =============================================================================
-- W2 onboarding: opaque join tokens, gym onboarding settings (directory,
-- house rules, device switch limit), device switch ledger, rate limiting.
--
-- Backward compatible with W1: no W1 table, policy, grant or function is
-- changed. New tables follow the W1 pattern (RLS on, explicit per-command
-- policies for `authenticated`, Supabase default privileges revoked and
-- re-granted narrowly, server-authoritative writes via service_role).
--
-- Tenant scope for every W2 server path is still derived from auth.uid() ->
-- gym_memberships (W1). Join tokens are the only way to name a gym before a
-- membership exists, and they never carry or reveal an internal id.
-- =============================================================================

create type public.join_token_status as enum ('active', 'rotated', 'revoked');
create type public.device_switch_method as enum ('self_service', 'staff_recovery');

-- -----------------------------------------------------------------------------
-- Join tokens. Only a SHA-256 digest of the opaque token is stored; the
-- plaintext is shown once to the owner/admin who rotates it (for the QR).
-- -----------------------------------------------------------------------------
create table public.gym_join_tokens (
  id          uuid primary key default gen_random_uuid(),
  gym_id      uuid not null references public.gyms (id) on delete restrict,
  token_hash  text not null unique check (token_hash ~ '^[A-Za-z0-9_-]{43}$'),
  status      public.join_token_status not null default 'active',
  created_by  uuid references auth.users (id) on delete set null,
  expires_at  timestamptz,
  created_at  timestamptz not null default now(),
  rotated_at  timestamptz,
  revoked_at  timestamptz,
  updated_at  timestamptz not null default now()
);
-- At most one live QR token per gym: rotation retires the previous one.
create unique index gym_join_tokens_one_active on public.gym_join_tokens (gym_id) where status = 'active';
create index gym_join_tokens_gym_created_idx on public.gym_join_tokens (gym_id, created_at desc);

-- -----------------------------------------------------------------------------
-- Per-gym onboarding settings (W2). Theme stays in gyms.theme_config (W1).
-- -----------------------------------------------------------------------------
create table public.gym_onboarding_settings (
  gym_id                    uuid primary key references public.gyms (id) on delete cascade,
  -- Row id so the W1 audit trigger (which records target_id = id) applies unchanged.
  id                        uuid not null unique default gen_random_uuid(),
  directory_listed          boolean not null default false,
  directory_join_enabled    boolean not null default false,
  house_rules               jsonb not null default '[]'::jsonb
    check (jsonb_typeof(house_rules) = 'array' and jsonb_array_length(house_rules) <= 20),
  device_switch_limit       integer not null default 2 check (device_switch_limit between 0 and 10),
  device_switch_window_days integer not null default 30 check (device_switch_window_days between 1 and 365),
  created_at                timestamptz not null default now(),
  updated_at                timestamptz not null default now(),
  constraint gym_onboarding_settings_join_requires_listing check (not directory_join_enabled or directory_listed)
);

-- -----------------------------------------------------------------------------
-- Device switch ledger: one row per trusted-device replacement (self-service
-- approval from the old device, or staff-assisted recovery). Append-only, so
-- every reference uses ON DELETE RESTRICT: a device, membership or approver
-- with switch history cannot be hard-deleted behind the ledger's back (same
-- stance as W1 transactions). Erasure requests are a W5 runbook procedure.
-- -----------------------------------------------------------------------------
create table public.device_switches (
  id              uuid primary key default gen_random_uuid(),
  gym_id          uuid not null,
  membership_id   uuid not null,
  from_device_id  uuid references public.device_registrations (id) on delete restrict,
  to_device_id    uuid not null references public.device_registrations (id) on delete restrict,
  method          public.device_switch_method not null,
  approved_by     uuid references auth.users (id) on delete restrict,
  over_limit      boolean not null default false,
  override_reason text check (override_reason is null or length(btrim(override_reason)) between 3 and 200),
  created_at      timestamptz not null default now(),
  constraint device_switches_membership_fk foreign key (gym_id, membership_id)
    references public.gym_memberships (gym_id, id) on delete restrict,
  constraint device_switches_override_has_reason check (not over_limit or override_reason is not null)
);
create index device_switches_gym_idx on public.device_switches (gym_id, created_at desc);
create index device_switches_membership_idx on public.device_switches (membership_id, created_at desc);
create index device_switches_from_device_idx on public.device_switches (from_device_id);
create index device_switches_to_device_idx on public.device_switches (to_device_id);

-- -----------------------------------------------------------------------------
-- Device pairing codes (server-only). A device registered through the W2 API
-- gets a short-lived code shown ONLY on that device. Approving it (from the
-- member's trusted device, or by staff after an in-person check) requires that
-- code, so approval is bound to one specific physical device. Pending rows
-- created any other way (e.g. W1's direct PostgREST insert) have no pairing
-- and can never be approved. Only a salted digest of the code is stored.
-- -----------------------------------------------------------------------------
create table public.device_pairings (
  device_id       uuid primary key references public.device_registrations (id) on delete cascade,
  gym_id          uuid not null,
  membership_id   uuid not null,
  code_hash       text not null check (code_hash ~ '^[A-Za-z0-9_-]{43}$'),
  failed_attempts integer not null default 0 check (failed_attempts between 0 and 100),
  expires_at      timestamptz not null,
  created_at      timestamptz not null default now(),
  constraint device_pairings_membership_fk foreign key (gym_id, membership_id)
    references public.gym_memberships (gym_id, id) on delete cascade
);
create index device_pairings_membership_idx on public.device_pairings (membership_id, expires_at);
create index device_pairings_gym_idx on public.device_pairings (gym_id);

-- -----------------------------------------------------------------------------
-- Rate limiting (private, server-only). Buckets are opaque digests computed by
-- the server (never raw IPs or user ids). Window is anchored at first hit.
-- -----------------------------------------------------------------------------
create table private.rate_limit_counters (
  bucket       text primary key check (bucket ~ '^[a-z_]+:[A-Za-z0-9_-]{16,64}$'),
  window_start timestamptz not null,
  hits         integer not null
);
create index rate_limit_counters_window_idx on private.rate_limit_counters (window_start);
alter table private.rate_limit_counters enable row level security;
revoke all on private.rate_limit_counters from public, anon, authenticated, service_role;

-- Counts one hit. Returns the hit count in the current window and, when over
-- the limit, the seconds until the window resets (0 when allowed). The caller
-- audits only the first denial of a window (hits = limit + 1), so a flood does
-- not grow audit_events without bound.
create function private.rate_limit_hit(p_bucket text, p_limit integer, p_window_seconds integer,
                                       out retry_after integer, out hits integer)
language plpgsql security definer
set search_path = ''
as $$
declare
  v_now timestamptz := clock_timestamp();
  v_window interval := make_interval(secs => p_window_seconds);
  v_hits integer;
  v_start timestamptz;
begin
  if p_limit < 1 or p_window_seconds < 1 then
    raise exception 'invalid rate limit' using errcode = 'invalid_parameter_value';
  end if;
  insert into private.rate_limit_counters as c (bucket, window_start, hits)
  values (p_bucket, v_now, 1)
  on conflict (bucket) do update
    set hits = case when c.window_start + v_window > v_now then c.hits + 1 else 1 end,
        window_start = case when c.window_start + v_window > v_now then c.window_start else v_now end
  returning c.hits, c.window_start into v_hits, v_start;

  if random() < 0.01 then
    delete from private.rate_limit_counters where window_start < v_now - interval '1 day';
  end if;

  hits := v_hits;
  retry_after := case when v_hits > p_limit
                      then greatest(1, ceil(extract(epoch from (v_start + v_window - v_now)))::integer)
                      else 0 end;
end
$$;

-- Seconds until the bucket's window resets if it is already over the limit,
-- else 0. Does not count a hit (used for lockouts after repeated failures).
create function private.rate_limit_peek(p_bucket text, p_limit integer, p_window_seconds integer)
returns integer
language sql stable security definer
set search_path = ''
as $$
  select coalesce((
    select greatest(1, ceil(extract(epoch from (c.window_start + make_interval(secs => p_window_seconds) - clock_timestamp())))::integer)
      from private.rate_limit_counters c
     where c.bucket = p_bucket
       and c.hits >= p_limit
       and c.window_start + make_interval(secs => p_window_seconds) > clock_timestamp()
  ), 0)
$$;

-- -----------------------------------------------------------------------------
-- Triggers (reuse W1 helpers; join-token lifecycle has its own guard)
-- -----------------------------------------------------------------------------
create function private.guard_join_token_change()
returns trigger
language plpgsql
set search_path = ''
as $$
begin
  if new.gym_id is distinct from old.gym_id or new.token_hash is distinct from old.token_hash
     or new.created_by is distinct from old.created_by then
    raise exception 'join token identity is immutable' using errcode = 'check_violation';
  end if;
  if new.status is distinct from old.status then
    if old.status <> 'active' then
      raise exception 'invalid join_token transition: % -> %', old.status, new.status using errcode = 'check_violation';
    end if;
    if new.status = 'rotated' then new.rotated_at := now(); end if;
    if new.status = 'revoked' then new.revoked_at := now(); end if;
  end if;
  return new;
end
$$;

create function private.reject_mutation()
returns trigger
language plpgsql
set search_path = ''
as $$
begin
  raise exception '% is append-only', tg_table_name using errcode = 'insufficient_privilege';
end
$$;

create trigger gym_join_tokens_touch before update on public.gym_join_tokens
  for each row execute function private.touch_updated_at();
create trigger gym_join_tokens_guard before update on public.gym_join_tokens
  for each row execute function private.guard_join_token_change();
create trigger gym_join_tokens_audit after insert or update on public.gym_join_tokens
  for each row execute function private.audit_row_change('gym_join_token');

create trigger gym_onboarding_settings_touch before update on public.gym_onboarding_settings
  for each row execute function private.touch_updated_at();
create trigger gym_onboarding_settings_immutable before update on public.gym_onboarding_settings
  for each row execute function private.guard_immutable_keys();
create trigger gym_onboarding_settings_audit after insert or update on public.gym_onboarding_settings
  for each row execute function private.audit_row_change('gym_onboarding_settings');

create trigger device_switches_append_only before update or delete on public.device_switches
  for each row execute function private.reject_mutation();
create trigger device_switches_audit after insert on public.device_switches
  for each row execute function private.audit_row_change('device_switch');

-- -----------------------------------------------------------------------------
-- Row-level security
-- -----------------------------------------------------------------------------
alter table public.gym_join_tokens         enable row level security;
alter table public.gym_onboarding_settings enable row level security;
alter table public.device_switches         enable row level security;
alter table public.device_pairings         enable row level security; -- no client policies: server-only

-- Join-token metadata (never the digest) is visible to the gym's owners/admins.
create policy gym_join_tokens_select_admin on public.gym_join_tokens
  for select to authenticated
  using (private.has_gym_role(gym_id, array['owner', 'admin']::public.gym_role[]));

-- Members read their own gym's settings (house rules); owners/admins edit them.
create policy gym_onboarding_settings_select_member on public.gym_onboarding_settings
  for select to authenticated
  using (gym_id in (select private.active_gym_ids()));
create policy gym_onboarding_settings_update_admin on public.gym_onboarding_settings
  for update to authenticated
  using (private.has_gym_role(gym_id, array['owner', 'admin']::public.gym_role[]))
  with check (private.has_gym_role(gym_id, array['owner', 'admin']::public.gym_role[]));

-- Switch history: the member's own rows, or staff+ of that gym.
create policy device_switches_select on public.device_switches
  for select to authenticated
  using (
    membership_id in (select private.my_membership_ids())
    or private.has_gym_role(gym_id, array['owner', 'admin', 'staff']::public.gym_role[])
  );

-- -----------------------------------------------------------------------------
-- Privileges (undo Supabase defaults, then grant exactly what policies need)
-- -----------------------------------------------------------------------------
revoke all on public.gym_join_tokens, public.gym_onboarding_settings, public.device_switches, public.device_pairings
  from public, anon, authenticated, service_role;

grant select (id, gym_id, status, created_by, expires_at, created_at, rotated_at, revoked_at, updated_at)
  on public.gym_join_tokens to authenticated;
grant select on public.gym_onboarding_settings to authenticated;
grant update (directory_listed, directory_join_enabled, house_rules, device_switch_limit, device_switch_window_days)
  on public.gym_onboarding_settings to authenticated;
grant select on public.device_switches to authenticated;

grant select, insert, update on public.gym_join_tokens, public.gym_onboarding_settings to service_role;
grant select, insert on public.device_switches to service_role;
grant select, insert, update, delete on public.device_pairings to service_role;

revoke all on function
  private.rate_limit_hit(text, integer, integer),
  private.rate_limit_peek(text, integer, integer),
  private.guard_join_token_change(),
  private.reject_mutation()
  from public, anon, authenticated, service_role;
grant execute on function private.rate_limit_hit(text, integer, integer), private.rate_limit_peek(text, integer, integer)
  to service_role;
