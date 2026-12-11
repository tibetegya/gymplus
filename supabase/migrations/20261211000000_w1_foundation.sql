-- =============================================================================
-- W1 foundation: identity, membership, tenancy, RLS, entitlements, audit.
--
-- Tenancy model
--   * gyms is the tenant. Every tenant-bearing row carries gym_id.
--   * Tenant scope is DERIVED from auth.uid() -> gym_memberships. Policies never
--     trust a gym_id supplied by the client; a client gym_id can only narrow
--     results that the caller's memberships already allow.
--   * Child rows reference (gym_id, membership_id) with composite foreign keys,
--     so a row cannot point at another tenant's membership.
--   * RLS is enabled on every table (default deny). anon gets no privileges.
--     authenticated gets only the table/column privileges that a policy then
--     narrows with explicit USING / WITH CHECK clauses.
--   * Entitlements (subscriptions), transaction settlement, device trust and
--     audit writes are server-authoritative: only service_role (server-only
--     credential) or SECURITY DEFINER triggers can change them.
-- =============================================================================

create schema if not exists private;
revoke all on schema private from public;
grant usage on schema private to authenticated, service_role;

-- -----------------------------------------------------------------------------
-- Explicit state vocabularies
-- -----------------------------------------------------------------------------
create type public.gym_role as enum ('owner', 'admin', 'staff', 'trainer', 'member');
create type public.membership_status as enum ('invited', 'active', 'suspended', 'ended');
create type public.entitlement_status as enum ('pending', 'active', 'grace', 'expired', 'suspended', 'cancelled');
create type public.transaction_status as enum ('pending', 'paid', 'failed', 'refunded', 'void');
create type public.payment_method as enum ('mtn_momo', 'airtel_money', 'cash', 'card');
create type public.device_status as enum ('pending', 'trusted', 'revoked');
create type public.audit_result as enum ('success', 'denied', 'error');
create type public.actor_type as enum ('user', 'service', 'system');

-- -----------------------------------------------------------------------------
-- Tables
-- -----------------------------------------------------------------------------
create table public.gyms (
  id           uuid primary key default gen_random_uuid(),
  slug         text not null unique check (slug ~ '^[a-z0-9]+(-[a-z0-9]+)*$'),
  name         text not null check (length(btrim(name)) > 0),
  neighborhood text,
  city         text not null default 'Kampala',
  tier         text not null default 'growth' check (tier in ('essentials', 'growth', 'enterprise')),
  theme_config jsonb not null default '{}'::jsonb check (jsonb_typeof(theme_config) = 'object'),
  gate_mode    text not null default 'reception_qr' check (gate_mode in ('manual', 'reception_qr', 'esp32_relay')),
  active       boolean not null default true,
  created_at   timestamptz not null default now(),
  updated_at   timestamptz not null default now()
);

-- Global person record (one per auth user). Not tenant-bearing, but visibility is
-- tenant-scoped through memberships (see policies).
create table public.profiles (
  id         uuid primary key references auth.users (id) on delete cascade,
  full_name  text,
  phone_e164 text check (phone_e164 ~ '^\+[1-9][0-9]{6,14}$'),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create table public.gym_memberships (
  id         uuid primary key default gen_random_uuid(),
  gym_id     uuid not null references public.gyms (id) on delete restrict,
  user_id    uuid not null references auth.users (id) on delete cascade,
  role       public.gym_role not null default 'member',
  status     public.membership_status not null default 'invited',
  starts_on  date not null default current_date,
  ends_on    date,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  constraint gym_memberships_one_per_user unique (gym_id, user_id),
  constraint gym_memberships_gym_id_id unique (gym_id, id),
  constraint gym_memberships_dates check (ends_on is null or ends_on >= starts_on)
);

-- Server-authoritative entitlement record.
create table public.subscriptions (
  id            uuid primary key default gen_random_uuid(),
  gym_id        uuid not null,
  membership_id uuid not null,
  plan_code     text not null check (length(btrim(plan_code)) > 0),
  status        public.entitlement_status not null default 'pending',
  starts_on     date,
  expires_on    date,
  created_at    timestamptz not null default now(),
  updated_at    timestamptz not null default now(),
  constraint subscriptions_membership_fk foreign key (gym_id, membership_id)
    references public.gym_memberships (gym_id, id) on delete cascade,
  constraint subscriptions_gym_id_id unique (gym_id, id),
  constraint subscriptions_dates check (expires_on is null or starts_on is null or expires_on >= starts_on),
  constraint subscriptions_live_has_window check (
    status not in ('active', 'grace') or (starts_on is not null and expires_on is not null)
  )
);

-- Provider-independent money movement. Provider webhooks (later unit) settle
-- these through the server; clients may only record pending cash entries.
create table public.transactions (
  id                uuid primary key default gen_random_uuid(),
  gym_id            uuid not null,
  membership_id     uuid not null,
  subscription_id   uuid,
  amount_ugx        bigint not null check (amount_ugx > 0),
  payment_method    public.payment_method not null,
  status            public.transaction_status not null default 'pending',
  provider          text,
  provider_ref      text,
  recorded_by       uuid references auth.users (id) on delete set null,
  plan_days         integer not null default 30 check (plan_days > 0),
  status_changed_at timestamptz not null default now(),
  created_at        timestamptz not null default now(),
  updated_at        timestamptz not null default now(),
  constraint transactions_membership_fk foreign key (gym_id, membership_id)
    references public.gym_memberships (gym_id, id) on delete restrict,
  constraint transactions_subscription_fk foreign key (gym_id, subscription_id)
    references public.subscriptions (gym_id, id) on delete restrict,
  constraint transactions_provider_ref unique (provider, provider_ref)
);

-- Device registrations. Only a hash/fingerprint of a device public key is stored,
-- never a secret. Trust and revocation are server decisions (W2/W4).
create table public.device_registrations (
  id              uuid primary key default gen_random_uuid(),
  gym_id          uuid not null,
  membership_id   uuid not null,
  label           text check (label is null or length(label) <= 80),
  device_key_hash text not null check (device_key_hash ~ '^[A-Za-z0-9+/=_-]{16,128}$'),
  status          public.device_status not null default 'pending',
  registered_at   timestamptz not null default now(),
  trusted_at      timestamptz,
  revoked_at      timestamptz,
  updated_at      timestamptz not null default now(),
  constraint device_registrations_membership_fk foreign key (gym_id, membership_id)
    references public.gym_memberships (gym_id, id) on delete cascade,
  constraint device_registrations_unique_key unique (membership_id, device_key_hash)
);

-- Append-only audit trail. No FK on actor so history survives user deletion.
create table public.audit_events (
  id            uuid primary key default gen_random_uuid(),
  gym_id        uuid references public.gyms (id) on delete restrict,
  actor_type    public.actor_type not null,
  actor_user_id uuid,
  actor_role    text,
  action        text not null check (action ~ '^[a-z_]+(\.[a-z_]+)+$'),
  target_table  text,
  target_id     uuid,
  result        public.audit_result not null,
  reason        text check (reason is null or length(reason) <= 500),
  metadata      jsonb not null default '{}'::jsonb check (jsonb_typeof(metadata) = 'object'),
  occurred_at   timestamptz not null default now(),
  constraint audit_events_user_actor check (actor_type <> 'user' or actor_user_id is not null)
);

-- -----------------------------------------------------------------------------
-- Indexes for policy lookups and tenant-scoped reads
-- (gym_id leading columns are already covered by the composite unique keys.)
-- -----------------------------------------------------------------------------
create index gym_memberships_user_active_idx
  on public.gym_memberships (user_id, gym_id) include (role)
  where status = 'active';
create index gym_memberships_user_idx on public.gym_memberships (user_id);
create index subscriptions_membership_idx on public.subscriptions (membership_id);
create unique index subscriptions_one_live_per_membership
  on public.subscriptions (membership_id) where status in ('active', 'grace');
create index transactions_gym_created_idx on public.transactions (gym_id, created_at desc);
create index transactions_membership_idx on public.transactions (membership_id);
create index transactions_subscription_idx on public.transactions (gym_id, subscription_id);
create index device_registrations_gym_idx on public.device_registrations (gym_id);
create index audit_events_gym_time_idx on public.audit_events (gym_id, occurred_at desc);
create index audit_events_actor_time_idx on public.audit_events (actor_user_id, occurred_at desc);

-- -----------------------------------------------------------------------------
-- Policy helpers. SECURITY DEFINER so they can read gym_memberships without
-- recursing into its own RLS; they only ever answer about auth.uid().
-- -----------------------------------------------------------------------------
create function private.active_gym_ids()
returns setof uuid
language sql stable security definer
set search_path = ''
as $$
  select m.gym_id
  from public.gym_memberships m
  where m.user_id = (select auth.uid())
    and m.status = 'active'
    and m.starts_on <= current_date
    and (m.ends_on is null or m.ends_on >= current_date)
$$;

create function private.has_gym_role(p_gym_id uuid, p_roles public.gym_role[])
returns boolean
language sql stable security definer
set search_path = ''
as $$
  select exists (
    select 1
    from public.gym_memberships m
    where m.user_id = (select auth.uid())
      and m.gym_id = p_gym_id
      and m.role = any (p_roles)
      and m.status = 'active'
      and m.starts_on <= current_date
      and (m.ends_on is null or m.ends_on >= current_date)
  )
$$;

-- All of the caller's memberships (any status) so members keep read access to
-- their own history; write paths use my_active_membership_ids().
create function private.my_membership_ids()
returns setof uuid
language sql stable security definer
set search_path = ''
as $$
  select m.id from public.gym_memberships m where m.user_id = (select auth.uid())
$$;

create function private.my_active_membership_ids()
returns setof uuid
language sql stable security definer
set search_path = ''
as $$
  select m.id
  from public.gym_memberships m
  where m.user_id = (select auth.uid())
    and m.status = 'active'
    and m.starts_on <= current_date
    and (m.ends_on is null or m.ends_on >= current_date)
$$;

-- Owners grant owner/admin; owners and admins grant staff/trainer/member.
create function private.can_assign_role(p_gym_id uuid, p_role public.gym_role)
returns boolean
language sql stable security definer
set search_path = ''
as $$
  select case
    when p_role in ('owner', 'admin') then private.has_gym_role(p_gym_id, array['owner']::public.gym_role[])
    else private.has_gym_role(p_gym_id, array['owner', 'admin']::public.gym_role[])
  end
$$;

-- Staff of a gym may see the profile of a person who has ACCEPTED membership of
-- that gym (active, suspended or ended). A pending invitation never exposes the
-- invitee's profile: consent comes first.
create function private.can_view_profile(p_user_id uuid)
returns boolean
language sql stable security definer
set search_path = ''
as $$
  select p_user_id = (select auth.uid())
    or exists (
      select 1
      from public.gym_memberships target
      where target.user_id = p_user_id
        and target.status <> 'invited'
        and private.has_gym_role(target.gym_id, array['owner', 'admin', 'staff']::public.gym_role[])
    )
$$;

-- Server-side entitlement check (contract for W4 access decisions).
create function private.has_active_entitlement(p_membership_id uuid, p_on date default current_date)
returns boolean
language sql stable security definer
set search_path = ''
as $$
  select exists (
    select 1
    from public.subscriptions s
    join public.gym_memberships m on m.id = s.membership_id and m.gym_id = s.gym_id
    where s.membership_id = p_membership_id
      and m.status = 'active'
      and s.status in ('active', 'grace')
      and p_on between s.starts_on and s.expires_on
  )
$$;

-- -----------------------------------------------------------------------------
-- Secret redaction for audit payloads (defense in depth; the server redacts too)
-- -----------------------------------------------------------------------------
create function private.is_sensitive_key(p_key text)
returns boolean
language sql immutable
set search_path = ''
as $$
  select p_key ~* '(pass(word)?|secret|token|api[_-]?key|service[_-]?role|authorization|cookie|otp|pin|signature|hmac|private[_-]?key|credential|session)'
$$;

create function private.redact_text(p_text text)
returns text
language sql immutable
set search_path = ''
as $$
  select regexp_replace(
           regexp_replace(
             p_text,
             'eyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+', '[REDACTED]', 'g'),
           '(bearer|basic)\s+[A-Za-z0-9._~+/=-]+', '\1 [REDACTED]', 'gi')
$$;

create function private.redact_jsonb(p_value jsonb)
returns jsonb
language plpgsql immutable
set search_path = ''
as $$
declare
  v_result jsonb;
  v_key text;
  v_item jsonb;
begin
  if p_value is null then
    return null;
  end if;
  case jsonb_typeof(p_value)
    when 'object' then
      v_result := '{}'::jsonb;
      for v_key, v_item in select key, value from jsonb_each(p_value) loop
        if private.is_sensitive_key(v_key) then
          v_result := v_result || jsonb_build_object(v_key, '[REDACTED]');
        else
          v_result := v_result || jsonb_build_object(v_key, private.redact_jsonb(v_item));
        end if;
      end loop;
      return v_result;
    when 'array' then
      select coalesce(jsonb_agg(private.redact_jsonb(e)), '[]'::jsonb) into v_result
      from jsonb_array_elements(p_value) e;
      return v_result;
    when 'string' then
      return to_jsonb(private.redact_text(p_value #>> '{}'));
    else
      return p_value;
  end case;
end
$$;

-- -----------------------------------------------------------------------------
-- Actor resolution and audit writing
-- -----------------------------------------------------------------------------
create function private.write_audit(
  p_gym_id uuid,
  p_action text,
  p_result public.audit_result,
  p_target_table text,
  p_target_id uuid,
  p_metadata jsonb default '{}'::jsonb,
  p_reason text default null,
  p_actor_user_id uuid default null
)
returns uuid
language plpgsql security definer
set search_path = ''
as $$
declare
  v_actor uuid := coalesce(p_actor_user_id, (select auth.uid()));
  v_jwt_role text := (select auth.role());
  v_actor_type public.actor_type;
  v_actor_role text;
  v_id uuid;
begin
  if v_actor is not null then
    v_actor_type := 'user';
    -- The actor's role in THIS gym, only while that membership is live.
    -- Anyone else (outsider, ex-member, invitee) is recorded as non_member,
    -- never as the role of the server credential that wrote the row.
    select m.role::text into v_actor_role
    from public.gym_memberships m
    where m.user_id = v_actor
      and m.gym_id = p_gym_id
      and m.status = 'active'
      and m.starts_on <= current_date
      and (m.ends_on is null or m.ends_on >= current_date);
    v_actor_role := coalesce(v_actor_role, 'non_member');
  elsif v_jwt_role = 'service_role' then
    v_actor_type := 'service';
    v_actor_role := 'service_role';
  else
    v_actor_type := 'system';
    v_actor_role := coalesce(v_jwt_role, current_user::text);
  end if;

  insert into public.audit_events
    (gym_id, actor_type, actor_user_id, actor_role, action, target_table, target_id, result, reason, metadata)
  values
    (p_gym_id, v_actor_type, v_actor, v_actor_role, p_action, p_target_table, p_target_id, p_result, p_reason,
     coalesce(p_metadata, '{}'::jsonb))
  returning id into v_id;
  return v_id;
end
$$;

-- Server API for recording decisions that never touch a row, e.g. a denied
-- cross-tenant request. Callable only with the server-only service_role.
create function public.record_audit_event(
  p_gym_id uuid,
  p_action text,
  p_result public.audit_result,
  p_reason text default null,
  p_target_table text default null,
  p_target_id uuid default null,
  p_metadata jsonb default '{}'::jsonb,
  p_actor_user_id uuid default null
)
returns uuid
language sql security definer
set search_path = ''
as $$
  select private.write_audit(p_gym_id, p_action, p_result, p_target_table, p_target_id,
                             p_metadata, p_reason, p_actor_user_id)
$$;

-- -----------------------------------------------------------------------------
-- Triggers: timestamps, tenant immutability, state machines, audit
-- -----------------------------------------------------------------------------
create function private.touch_updated_at()
returns trigger
language plpgsql
set search_path = ''
as $$
begin
  new.updated_at := now();
  return new;
end
$$;

-- Rows never move between tenants or owners, regardless of caller.
create function private.guard_immutable_keys()
returns trigger
language plpgsql
set search_path = ''
as $$
begin
  if to_jsonb(new) ? 'gym_id' and (to_jsonb(new) ->> 'gym_id') is distinct from (to_jsonb(old) ->> 'gym_id') then
    raise exception 'gym_id is immutable on %', tg_table_name using errcode = 'check_violation';
  end if;
  if to_jsonb(new) ? 'membership_id'
     and (to_jsonb(new) ->> 'membership_id') is distinct from (to_jsonb(old) ->> 'membership_id') then
    raise exception 'membership_id is immutable on %', tg_table_name using errcode = 'check_violation';
  end if;
  if to_jsonb(new) ? 'user_id' and (to_jsonb(new) ->> 'user_id') is distinct from (to_jsonb(old) ->> 'user_id') then
    raise exception 'user_id is immutable on %', tg_table_name using errcode = 'check_violation';
  end if;
  return new;
end
$$;

-- Allowed transitions, kept in one place so docs/tests/app code mirror them.
create function private.is_allowed_transition(p_kind text, p_from text, p_to text)
returns boolean
language sql immutable
set search_path = ''
as $$
  select p_from = p_to or (p_kind, p_from, p_to) in (
    -- membership_status
    ('membership', 'invited',   'active'),
    ('membership', 'invited',   'ended'),
    ('membership', 'active',    'suspended'),
    ('membership', 'active',    'ended'),
    ('membership', 'suspended', 'active'),
    ('membership', 'suspended', 'ended'),
    -- entitlement_status
    ('entitlement', 'pending',   'active'),
    ('entitlement', 'pending',   'cancelled'),
    ('entitlement', 'active',    'grace'),
    ('entitlement', 'active',    'expired'),
    ('entitlement', 'active',    'suspended'),
    ('entitlement', 'active',    'cancelled'),
    ('entitlement', 'grace',     'active'),
    ('entitlement', 'grace',     'expired'),
    ('entitlement', 'grace',     'cancelled'),
    ('entitlement', 'suspended', 'active'),
    ('entitlement', 'suspended', 'expired'),
    ('entitlement', 'suspended', 'cancelled'),
    ('entitlement', 'expired',   'active'),
    ('entitlement', 'expired',   'cancelled'),
    -- transaction_status
    ('transaction', 'pending', 'paid'),
    ('transaction', 'pending', 'failed'),
    ('transaction', 'pending', 'void'),
    ('transaction', 'paid',    'refunded'),
    -- device_status
    ('device', 'pending', 'trusted'),
    ('device', 'pending', 'revoked'),
    ('device', 'trusted', 'revoked')
  )
$$;

create function private.guard_status_transition()
returns trigger
language plpgsql security definer
set search_path = ''
as $$
declare
  v_kind text := tg_argv[0];
begin
  if new.status is distinct from old.status then
    if not private.is_allowed_transition(v_kind, old.status::text, new.status::text) then
      raise exception 'invalid % transition: % -> %', v_kind, old.status, new.status
        using errcode = 'check_violation';
    end if;
    if tg_table_name = 'transactions' then
      new.status_changed_at := now();
    elsif tg_table_name = 'device_registrations' then
      if new.status = 'trusted' then new.trusted_at := now(); end if;
      if new.status = 'revoked' then new.revoked_at := now(); end if;
    end if;
  end if;
  return new;
end
$$;

-- Generic row audit. Records only identifiers, changed column names and
-- state transitions (status/role) - never full rows, PII values or secrets.
create function private.audit_row_change()
returns trigger
language plpgsql security definer
set search_path = ''
as $$
declare
  v_entity text := tg_argv[0];
  v_new jsonb := to_jsonb(new);
  v_old jsonb := case when tg_op = 'UPDATE' then to_jsonb(old) else null end;
  v_gym uuid := case when tg_table_name = 'gyms' then new.id else (v_new ->> 'gym_id')::uuid end;
  v_changed text[];
  v_meta jsonb := '{}'::jsonb;
  v_field text;
  v_action text;
begin
  if tg_op = 'INSERT' then
    v_action := v_entity || '.created';
    foreach v_field in array array['status', 'role', 'payment_method', 'amount_ugx', 'plan_code'] loop
      if v_new ? v_field then
        v_meta := v_meta || jsonb_build_object(v_field, v_new -> v_field);
      end if;
    end loop;
  else
    select coalesce(array_agg(n.key order by n.key), '{}')
      into v_changed
    from jsonb_each(v_new) n
    where n.key not in ('updated_at', 'status_changed_at', 'trusted_at', 'revoked_at')
      and n.value is distinct from (v_old -> n.key);

    if cardinality(v_changed) = 0 then
      return new;
    end if;

    v_meta := jsonb_build_object('changed', to_jsonb(v_changed));
    if 'role' = any (v_changed) then
      v_meta := v_meta || jsonb_build_object('role', jsonb_build_object('from', v_old -> 'role', 'to', v_new -> 'role'));
    end if;
    if 'status' = any (v_changed) then
      v_meta := v_meta || jsonb_build_object('status', jsonb_build_object('from', v_old -> 'status', 'to', v_new -> 'status'));
    end if;

    v_action := v_entity || case
      when 'role' = any (v_changed) then '.role_changed'
      when 'status' = any (v_changed) then '.status_changed'
      else '.updated'
    end;
  end if;

  perform private.write_audit(v_gym, v_action, 'success', tg_table_name, (v_new ->> 'id')::uuid, v_meta);
  return new;
end
$$;

-- Audit rows are sanitized on the way in and immutable afterwards.
create function private.sanitize_audit_event()
returns trigger
language plpgsql security definer
set search_path = ''
as $$
begin
  new.metadata := private.redact_jsonb(coalesce(new.metadata, '{}'::jsonb));
  new.reason := private.redact_text(new.reason);
  new.occurred_at := now();
  return new;
end
$$;

create function private.reject_audit_mutation()
returns trigger
language plpgsql
set search_path = ''
as $$
begin
  raise exception 'audit_events is append-only' using errcode = 'insufficient_privilege';
end
$$;

create trigger gyms_touch before update on public.gyms
  for each row execute function private.touch_updated_at();
create trigger profiles_touch before update on public.profiles
  for each row execute function private.touch_updated_at();
create trigger gym_memberships_touch before update on public.gym_memberships
  for each row execute function private.touch_updated_at();
create trigger subscriptions_touch before update on public.subscriptions
  for each row execute function private.touch_updated_at();
create trigger transactions_touch before update on public.transactions
  for each row execute function private.touch_updated_at();
create trigger device_registrations_touch before update on public.device_registrations
  for each row execute function private.touch_updated_at();

create trigger gym_memberships_immutable before update on public.gym_memberships
  for each row execute function private.guard_immutable_keys();
create trigger subscriptions_immutable before update on public.subscriptions
  for each row execute function private.guard_immutable_keys();
create trigger transactions_immutable before update on public.transactions
  for each row execute function private.guard_immutable_keys();
create trigger device_registrations_immutable before update on public.device_registrations
  for each row execute function private.guard_immutable_keys();

create trigger gym_memberships_transition before update of status on public.gym_memberships
  for each row execute function private.guard_status_transition('membership');
create trigger subscriptions_transition before update of status on public.subscriptions
  for each row execute function private.guard_status_transition('entitlement');
create trigger transactions_transition before update of status on public.transactions
  for each row execute function private.guard_status_transition('transaction');
create trigger device_registrations_transition before update of status on public.device_registrations
  for each row execute function private.guard_status_transition('device');

create trigger gyms_audit after insert or update on public.gyms
  for each row execute function private.audit_row_change('gym');
create trigger gym_memberships_audit after insert or update on public.gym_memberships
  for each row execute function private.audit_row_change('gym_membership');
create trigger subscriptions_audit after insert or update on public.subscriptions
  for each row execute function private.audit_row_change('subscription');
create trigger transactions_audit after insert or update on public.transactions
  for each row execute function private.audit_row_change('transaction');
create trigger device_registrations_audit after insert or update on public.device_registrations
  for each row execute function private.audit_row_change('device_registration');

create trigger audit_events_sanitize before insert on public.audit_events
  for each row execute function private.sanitize_audit_event();
create trigger audit_events_append_only before update or delete on public.audit_events
  for each row execute function private.reject_audit_mutation();
create trigger audit_events_no_truncate before truncate on public.audit_events
  for each statement execute function private.reject_audit_mutation();

-- -----------------------------------------------------------------------------
-- Row-level security: enabled everywhere, explicit USING / WITH CHECK
-- -----------------------------------------------------------------------------
alter table public.gyms                 enable row level security;
alter table public.profiles             enable row level security;
alter table public.gym_memberships      enable row level security;
alter table public.subscriptions        enable row level security;
alter table public.transactions         enable row level security;
alter table public.device_registrations enable row level security;
alter table public.audit_events         enable row level security;

-- gyms: members see their own gyms; owners/admins edit presentation fields.
create policy gyms_select_member on public.gyms
  for select to authenticated
  using (id in (select private.active_gym_ids()));
create policy gyms_update_admin on public.gyms
  for update to authenticated
  using (private.has_gym_role(id, array['owner', 'admin']::public.gym_role[]))
  with check (private.has_gym_role(id, array['owner', 'admin']::public.gym_role[]));

-- profiles: self, plus staff of a gym the person belongs to.
create policy profiles_select on public.profiles
  for select to authenticated
  using (private.can_view_profile(id));
create policy profiles_insert_self on public.profiles
  for insert to authenticated
  with check (id = (select auth.uid()));
create policy profiles_update_self on public.profiles
  for update to authenticated
  using (id = (select auth.uid()))
  with check (id = (select auth.uid()));

-- gym_memberships: own rows, or staff+ of the same gym.
-- Membership CREATION is server-only (service role: validated join token /
-- invitation flow, W2). An invitation is ACCEPTED only by the invitee through
-- public.respond_to_gym_invitation(). Owners/admins manage accepted memberships
-- of other people in their gym (role, suspend/reactivate, end) and cannot
-- escalate, touch their own row, or touch pending invitations.
create policy gym_memberships_select on public.gym_memberships
  for select to authenticated
  using (
    user_id = (select auth.uid())
    or private.has_gym_role(gym_id, array['owner', 'admin', 'staff']::public.gym_role[])
  );
create policy gym_memberships_update_admin on public.gym_memberships
  for update to authenticated
  using (
    user_id <> (select auth.uid())
    and status <> 'invited'
    and private.can_assign_role(gym_id, role)
  )
  with check (
    user_id <> (select auth.uid())
    and status <> 'invited'
    and private.can_assign_role(gym_id, role)
  );

-- The only client path out of 'invited': the invitee accepts (-> active) or
-- declines (-> ended) their own invitation. Role and gym cannot be changed here.
create function public.respond_to_gym_invitation(p_membership_id uuid, p_accept boolean)
returns public.membership_status
language plpgsql security definer
set search_path = ''
as $$
declare
  v_status public.membership_status;
begin
  update public.gym_memberships m
     set status = case when p_accept then 'active'::public.membership_status else 'ended'::public.membership_status end,
         ends_on = case when p_accept then m.ends_on else greatest(m.starts_on, current_date) end
   where m.id = p_membership_id
     and m.user_id = (select auth.uid())
     and m.status = 'invited'
  returning m.status into v_status;
  if v_status is null then
    raise exception 'no pending invitation for this user' using errcode = 'insufficient_privilege';
  end if;
  return v_status;
end
$$;

-- subscriptions (entitlements): read-only to clients; server-authoritative.
create policy subscriptions_select on public.subscriptions
  for select to authenticated
  using (
    membership_id in (select private.my_membership_ids())
    or private.has_gym_role(gym_id, array['owner', 'admin', 'staff']::public.gym_role[])
  );

-- transactions: own rows or staff+; staff may record a pending cash entry
-- attributed to themselves. Settlement is server-only.
create policy transactions_select on public.transactions
  for select to authenticated
  using (
    membership_id in (select private.my_membership_ids())
    or private.has_gym_role(gym_id, array['owner', 'admin', 'staff']::public.gym_role[])
  );
create policy transactions_insert_staff_cash on public.transactions
  for insert to authenticated
  with check (
    private.has_gym_role(gym_id, array['owner', 'admin', 'staff']::public.gym_role[])
    and recorded_by = (select auth.uid())
    and status = 'pending'
    and payment_method = 'cash'
    and provider is null
    and provider_ref is null
  );

-- device_registrations: own rows or staff+; a member may register a pending
-- device on their own active membership. Trust/revocation is server-only.
create policy device_registrations_select on public.device_registrations
  for select to authenticated
  using (
    membership_id in (select private.my_membership_ids())
    or private.has_gym_role(gym_id, array['owner', 'admin', 'staff']::public.gym_role[])
  );
create policy device_registrations_insert_self on public.device_registrations
  for insert to authenticated
  with check (
    membership_id in (select private.my_active_membership_ids())
    and status = 'pending'
  );

-- audit_events: owners/admins read their gym's trail. Writes only via triggers
-- and the service-role RPC.
create policy audit_events_select_admin on public.audit_events
  for select to authenticated
  using (private.has_gym_role(gym_id, array['owner', 'admin']::public.gym_role[]));

-- -----------------------------------------------------------------------------
-- Privileges. Supabase grants broad defaults on public; reset them explicitly
-- so that "no grant" and "no policy" both mean deny.
-- -----------------------------------------------------------------------------
-- service_role is included: Supabase's default privileges give it ALL (incl.
-- TRUNCATE/TRIGGER/REFERENCES); it gets back only the DML it needs below.
revoke all on public.gyms, public.profiles, public.gym_memberships, public.subscriptions,
              public.transactions, public.device_registrations, public.audit_events
  from public, anon, authenticated, service_role;

grant select on public.gyms to authenticated;
grant update (name, neighborhood, theme_config) on public.gyms to authenticated;

grant select on public.profiles to authenticated;
grant insert (id, full_name, phone_e164) on public.profiles to authenticated;
grant update (full_name, phone_e164) on public.profiles to authenticated;

grant select on public.gym_memberships to authenticated;
grant update (role, status, ends_on) on public.gym_memberships to authenticated;

grant select on public.subscriptions to authenticated;

grant select on public.transactions to authenticated;
grant insert (gym_id, membership_id, subscription_id, amount_ugx, payment_method, status, provider,
              provider_ref, recorded_by, plan_days)
  on public.transactions to authenticated;

grant select on public.device_registrations to authenticated;
grant insert (gym_id, membership_id, label, device_key_hash, status) on public.device_registrations to authenticated;

grant select on public.audit_events to authenticated;

-- service_role (server-only key; BYPASSRLS in Supabase).
grant select, insert, update, delete on public.gyms, public.profiles, public.gym_memberships,
  public.subscriptions, public.transactions, public.device_registrations to service_role;
grant select, insert on public.audit_events to service_role;

revoke all on all functions in schema private from public;
grant execute on function
  private.active_gym_ids(),
  private.has_gym_role(uuid, public.gym_role[]),
  private.my_membership_ids(),
  private.my_active_membership_ids(),
  private.can_assign_role(uuid, public.gym_role),
  private.can_view_profile(uuid)
  to authenticated, service_role;
grant execute on function
  private.has_active_entitlement(uuid, date),
  private.is_allowed_transition(text, text, text)
  to service_role;

revoke all on function public.record_audit_event(uuid, text, public.audit_result, text, text, uuid, jsonb, uuid)
  from public, anon, authenticated;
grant execute on function public.record_audit_event(uuid, text, public.audit_result, text, text, uuid, jsonb, uuid)
  to service_role;

revoke all on function public.respond_to_gym_invitation(uuid, boolean) from public, anon, authenticated, service_role;
grant execute on function public.respond_to_gym_invitation(uuid, boolean) to authenticated;
