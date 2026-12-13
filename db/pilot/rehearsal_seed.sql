-- W5 deterministic multi-gym REHEARSAL seed.
--
-- Applied AFTER the migrations (and optionally after db/seed/*.sql) to a
-- local or staging database for receptionist rehearsal, metrics checks and
-- backup/restore verification:
--     npm run db:reset -- --rehearsal        (local docker or $DATABASE_URL)
-- It is NOT part of db/seed/, so the automated test fixture is unchanged,
-- and it must NEVER be applied to production: every identity, phone number and
-- device secret below is fictional and published in this repository.
--
-- Deterministic: fixed UUIDs, fixed device secrets, fixed workout events with
-- canonical idempotency keys (tests/db/rehearsal-seed.test.ts recomputes them),
-- entitlement dates relative to current_date. Row ids, member_seq and business
-- columns are identical on every application; only server timestamps
-- (created_at, decided_at, audit occurred_at) differ.
--
-- Two isolated gyms, each with every receptionist-facing state:
--   Gym R1 "Rehearsal Gym Kololo"  slug rehearsal-gym-kololo  (directory join open)
--   Gym R2 "Rehearsal Gym Ntinda"  slug rehearsal-gym-ntinda  (QR join only)
--
--   id suffix  R1 (f1...)                         R2 (f2...)
--   ...01      owner                               owner
--   ...02      receptionist (staff, trusted tablet) receptionist (staff, trusted tablet)
--   ...03      READY member (plan + trusted phone) READY member (plan + trusted phone)
--   ...04      LAPSED member (plan expired 5d ago) LAPSED member (plan expired 2d ago)
--   ...05      member whose new phone is PENDING   -
--   ...06      member with NO device yet           -
--   ...07      SUSPENDED member                    -
--   f9...01    DUAL: ready member of both gyms (must choose a gym in the app)
--   f9...02    FRESH: signed up, no gym yet (join rehearsal: rotate a QR token first)
--
-- Device secrets (x-gymplus-device header values, REHEARSAL ONLY):
--   rehearsal-only-device-secret-<role>-<gym>, right-padded with 0 to 48 chars.
--   e.g. R1 receptionist tablet: rehearsal-only-device-secret-reception-r10000000
--   Labels: reception-r1, ready-r1, lapsed-r1, pending-old-r1, pending-new-r1,
--   suspended-r1, dual-r1, reception-r2, ready-r2, lapsed-r2, dual-r2.

create function pg_temp.device_secret(p_label text) returns text
language sql immutable as $$ select rpad('rehearsal-only-device-secret-' || p_label, 48, '0') $$;
create function pg_temp.device_hash(p_label text) returns text
language sql immutable as $$
  select translate(rtrim(encode(sha256(convert_to('gymplus-device:' || pg_temp.device_secret(p_label), 'UTF8')), 'base64'), '='), '+/', '-_')
$$;
create function pg_temp.b64url_sha256(p_text text) returns text
language sql immutable as $$
  select translate(rtrim(encode(sha256(convert_to(p_text, 'UTF8')), 'base64'), '='), '+/', '-_')
$$;

-- ---------------------------------------------------------------------------
-- Identities (fictional; .invalid addresses, +256 7000 test range)
-- ---------------------------------------------------------------------------
insert into auth.users (id, email) values
  ('f1000000-0000-4000-8000-000000000001', 'owner.r1@rehearsal.invalid'),
  ('f1000000-0000-4000-8000-000000000002', 'reception.r1@rehearsal.invalid'),
  ('f1000000-0000-4000-8000-000000000003', 'ready.r1@rehearsal.invalid'),
  ('f1000000-0000-4000-8000-000000000004', 'lapsed.r1@rehearsal.invalid'),
  ('f1000000-0000-4000-8000-000000000005', 'pending.r1@rehearsal.invalid'),
  ('f1000000-0000-4000-8000-000000000006', 'nodevice.r1@rehearsal.invalid'),
  ('f1000000-0000-4000-8000-000000000007', 'suspended.r1@rehearsal.invalid'),
  ('f2000000-0000-4000-8000-000000000001', 'owner.r2@rehearsal.invalid'),
  ('f2000000-0000-4000-8000-000000000002', 'reception.r2@rehearsal.invalid'),
  ('f2000000-0000-4000-8000-000000000003', 'ready.r2@rehearsal.invalid'),
  ('f2000000-0000-4000-8000-000000000004', 'lapsed.r2@rehearsal.invalid'),
  ('f9000000-0000-4000-8000-000000000001', 'dual.rehearsal@rehearsal.invalid'),
  ('f9000000-0000-4000-8000-000000000002', 'fresh.rehearsal@rehearsal.invalid');

insert into public.profiles (id, full_name, phone_e164) values
  ('f1000000-0000-4000-8000-000000000001', 'Rehearsal Owner Kololo',  '+256700000501'),
  ('f1000000-0000-4000-8000-000000000002', 'Rita Reception',          '+256700000502'),
  ('f1000000-0000-4000-8000-000000000003', 'Rehema Ready',            '+256700000503'),
  ('f1000000-0000-4000-8000-000000000004', 'Lukas Lapsed',            '+256700000504'),
  ('f1000000-0000-4000-8000-000000000005', 'Peter Pending',           '+256700000505'),
  ('f1000000-0000-4000-8000-000000000006', 'Nora Nodevice',           '+256700000506'),
  ('f1000000-0000-4000-8000-000000000007', 'Samuel Suspended',        '+256700000507'),
  ('f2000000-0000-4000-8000-000000000001', 'Rehearsal Owner Ntinda',  '+256700000601'),
  ('f2000000-0000-4000-8000-000000000002', 'Ruth Reception',          '+256700000602'),
  ('f2000000-0000-4000-8000-000000000003', 'Robert Ready',            '+256700000603'),
  ('f2000000-0000-4000-8000-000000000004', 'Linda Lapsed',            '+256700000604'),
  ('f9000000-0000-4000-8000-000000000001', 'Daisy Dual',              '+256700000701');
-- The FRESH user has no profile yet: the join flow creates it.

-- ---------------------------------------------------------------------------
-- Gyms, onboarding settings, desks
-- ---------------------------------------------------------------------------
insert into public.gyms (id, slug, name, neighborhood, tier, theme_config) values
  ('f1aaaaaa-0000-4000-8000-000000000001', 'rehearsal-gym-kololo', 'Rehearsal Gym Kololo', 'Kololo', 'growth',
   '{"primary_color": "#7C3AED", "accent_color": "#F97316", "logo_url": "https://cdn.gymplus.invalid/rehearsal-gym-kololo/logo.png"}'),
  ('f2bbbbbb-0000-4000-8000-000000000001', 'rehearsal-gym-ntinda', 'Rehearsal Gym Ntinda', 'Ntinda', 'essentials',
   '{"primary_color": "#0F766E", "accent_color": "#FACC15", "logo_url": "https://cdn.gymplus.invalid/rehearsal-gym-ntinda/logo.png"}');

insert into public.gym_onboarding_settings
  (id, gym_id, directory_listed, directory_join_enabled, house_rules, device_switch_limit, device_switch_window_days)
values
  ('f1300000-0000-4000-8000-000000000001', 'f1aaaaaa-0000-4000-8000-000000000001', true, true,
   '["Show your Gymplus pass at reception", "Scan the desk QR on your own phone"]', 2, 30),
  ('f2300000-0000-4000-8000-000000000001', 'f2bbbbbb-0000-4000-8000-000000000001', true, false,
   '["Closed-toe shoes only", "Scan the desk QR on your own phone"]', 1, 30);

insert into public.reception_desks (id, gym_id, label, active) values
  ('f1500000-0000-4000-8000-000000000001', 'f1aaaaaa-0000-4000-8000-000000000001', 'Front desk', true),
  ('f2500000-0000-4000-8000-000000000001', 'f2bbbbbb-0000-4000-8000-000000000001', 'Front desk', true);

-- ---------------------------------------------------------------------------
-- Memberships and entitlements
-- ---------------------------------------------------------------------------
insert into public.gym_memberships (id, gym_id, user_id, role, status, starts_on, ends_on) values
  ('f1100000-0000-4000-8000-000000000001', 'f1aaaaaa-0000-4000-8000-000000000001', 'f1000000-0000-4000-8000-000000000001', 'owner',  'active',    current_date - 120, null),
  ('f1100000-0000-4000-8000-000000000002', 'f1aaaaaa-0000-4000-8000-000000000001', 'f1000000-0000-4000-8000-000000000002', 'staff',  'active',    current_date - 90,  null),
  ('f1100000-0000-4000-8000-000000000003', 'f1aaaaaa-0000-4000-8000-000000000001', 'f1000000-0000-4000-8000-000000000003', 'member', 'active',    current_date - 40,  null),
  ('f1100000-0000-4000-8000-000000000004', 'f1aaaaaa-0000-4000-8000-000000000001', 'f1000000-0000-4000-8000-000000000004', 'member', 'active',    current_date - 70,  null),
  ('f1100000-0000-4000-8000-000000000005', 'f1aaaaaa-0000-4000-8000-000000000001', 'f1000000-0000-4000-8000-000000000005', 'member', 'active',    current_date - 20,  null),
  ('f1100000-0000-4000-8000-000000000006', 'f1aaaaaa-0000-4000-8000-000000000001', 'f1000000-0000-4000-8000-000000000006', 'member', 'active',    current_date - 1,   null),
  ('f1100000-0000-4000-8000-000000000007', 'f1aaaaaa-0000-4000-8000-000000000001', 'f1000000-0000-4000-8000-000000000007', 'member', 'suspended', current_date - 50,  null),
  ('f1100000-0000-4000-8000-000000000009', 'f1aaaaaa-0000-4000-8000-000000000001', 'f9000000-0000-4000-8000-000000000001', 'member', 'active',    current_date - 15,  null),
  ('f2100000-0000-4000-8000-000000000001', 'f2bbbbbb-0000-4000-8000-000000000001', 'f2000000-0000-4000-8000-000000000001', 'owner',  'active',    current_date - 120, null),
  ('f2100000-0000-4000-8000-000000000002', 'f2bbbbbb-0000-4000-8000-000000000001', 'f2000000-0000-4000-8000-000000000002', 'staff',  'active',    current_date - 90,  null),
  ('f2100000-0000-4000-8000-000000000003', 'f2bbbbbb-0000-4000-8000-000000000001', 'f2000000-0000-4000-8000-000000000003', 'member', 'active',    current_date - 40,  null),
  ('f2100000-0000-4000-8000-000000000004', 'f2bbbbbb-0000-4000-8000-000000000001', 'f2000000-0000-4000-8000-000000000004', 'member', 'active',    current_date - 70,  null),
  ('f2100000-0000-4000-8000-000000000009', 'f2bbbbbb-0000-4000-8000-000000000001', 'f9000000-0000-4000-8000-000000000001', 'member', 'active',    current_date - 15,  null);

insert into public.subscriptions (id, gym_id, membership_id, plan_code, status, starts_on, expires_on) values
  ('f1200000-0000-4000-8000-000000000003', 'f1aaaaaa-0000-4000-8000-000000000001', 'f1100000-0000-4000-8000-000000000003', 'monthly', 'active',  current_date - 10, current_date + 20),
  ('f1200000-0000-4000-8000-000000000004', 'f1aaaaaa-0000-4000-8000-000000000001', 'f1100000-0000-4000-8000-000000000004', 'monthly', 'expired', current_date - 35, current_date - 5),
  ('f1200000-0000-4000-8000-000000000005', 'f1aaaaaa-0000-4000-8000-000000000001', 'f1100000-0000-4000-8000-000000000005', 'monthly', 'active',  current_date - 2,  current_date + 28),
  ('f1200000-0000-4000-8000-000000000006', 'f1aaaaaa-0000-4000-8000-000000000001', 'f1100000-0000-4000-8000-000000000006', 'monthly', 'active',  current_date - 1,  current_date + 29),
  ('f1200000-0000-4000-8000-000000000009', 'f1aaaaaa-0000-4000-8000-000000000001', 'f1100000-0000-4000-8000-000000000009', 'monthly', 'active',  current_date - 5,  current_date + 25),
  ('f2200000-0000-4000-8000-000000000003', 'f2bbbbbb-0000-4000-8000-000000000001', 'f2100000-0000-4000-8000-000000000003', 'monthly', 'active',  current_date - 10, current_date + 20),
  ('f2200000-0000-4000-8000-000000000004', 'f2bbbbbb-0000-4000-8000-000000000001', 'f2100000-0000-4000-8000-000000000004', 'monthly', 'expired', current_date - 32, current_date - 2),
  ('f2200000-0000-4000-8000-000000000009', 'f2bbbbbb-0000-4000-8000-000000000001', 'f2100000-0000-4000-8000-000000000009', 'monthly', 'active',  current_date - 5,  current_date + 25);

-- ---------------------------------------------------------------------------
-- Devices (digests of the published rehearsal secrets)
-- ---------------------------------------------------------------------------
insert into public.device_registrations (id, gym_id, membership_id, label, device_key_hash, status) values
  ('f1400000-0000-4000-8000-000000000002', 'f1aaaaaa-0000-4000-8000-000000000001', 'f1100000-0000-4000-8000-000000000002', 'R1 reception tablet', pg_temp.device_hash('reception-r1'), 'trusted'),
  ('f1400000-0000-4000-8000-000000000003', 'f1aaaaaa-0000-4000-8000-000000000001', 'f1100000-0000-4000-8000-000000000003', 'Ready phone',         pg_temp.device_hash('ready-r1'),     'trusted'),
  ('f1400000-0000-4000-8000-000000000004', 'f1aaaaaa-0000-4000-8000-000000000001', 'f1100000-0000-4000-8000-000000000004', 'Lapsed phone',        pg_temp.device_hash('lapsed-r1'),    'trusted'),
  ('f1400000-0000-4000-8000-000000000005', 'f1aaaaaa-0000-4000-8000-000000000001', 'f1100000-0000-4000-8000-000000000005', 'Old phone',           pg_temp.device_hash('pending-old-r1'), 'trusted'),
  ('f1400000-0000-4000-8000-000000000015', 'f1aaaaaa-0000-4000-8000-000000000001', 'f1100000-0000-4000-8000-000000000005', 'New phone',           pg_temp.device_hash('pending-new-r1'), 'pending'),
  ('f1400000-0000-4000-8000-000000000007', 'f1aaaaaa-0000-4000-8000-000000000001', 'f1100000-0000-4000-8000-000000000007', 'Suspended phone',     pg_temp.device_hash('suspended-r1'), 'trusted'),
  ('f1400000-0000-4000-8000-000000000009', 'f1aaaaaa-0000-4000-8000-000000000001', 'f1100000-0000-4000-8000-000000000009', 'Dual phone (R1)',     pg_temp.device_hash('dual-r1'),      'trusted'),
  ('f2400000-0000-4000-8000-000000000002', 'f2bbbbbb-0000-4000-8000-000000000001', 'f2100000-0000-4000-8000-000000000002', 'R2 reception tablet', pg_temp.device_hash('reception-r2'), 'trusted'),
  ('f2400000-0000-4000-8000-000000000003', 'f2bbbbbb-0000-4000-8000-000000000001', 'f2100000-0000-4000-8000-000000000003', 'Ready phone',         pg_temp.device_hash('ready-r2'),     'trusted'),
  ('f2400000-0000-4000-8000-000000000004', 'f2bbbbbb-0000-4000-8000-000000000001', 'f2100000-0000-4000-8000-000000000004', 'Lapsed phone',        pg_temp.device_hash('lapsed-r2'),    'trusted'),
  ('f2400000-0000-4000-8000-000000000009', 'f2bbbbbb-0000-4000-8000-000000000001', 'f2100000-0000-4000-8000-000000000009', 'Dual phone (R2)',     pg_temp.device_hash('dual-r2'),      'trusted');
-- The pending "New phone" has no pairing code row on purpose: the rehearsal
-- re-registers it through POST /api/me/devices to obtain a live code.

-- ---------------------------------------------------------------------------
-- Workout history: one finished session per READY member, with canonical
-- idempotency keys (computeIdempotencyKey(gym slug, event)).
-- ---------------------------------------------------------------------------
insert into public.workout_events
  (id, gym_id, membership_id, event_id, idempotency_key, event_type, session_id, occurred_at, client_seq, data, member_seq)
values
  ('f1700000-0000-4000-8000-000000000001', 'f1aaaaaa-0000-4000-8000-000000000001', 'f1100000-0000-4000-8000-000000000003', 'f1600000-0000-4000-8000-000000000001',
   'wk1_1AWxrAGcDpa3U2EwsnfGdHcb0ZYzYpXx22-HCFcxYmA', 'session_started', 'f1600000-0000-4000-8000-0000000000a1',
   '2026-12-01T05:30:00.000Z', 1, '{"title": "Rehearsal session"}', 1),
  ('f1700000-0000-4000-8000-000000000002', 'f1aaaaaa-0000-4000-8000-000000000001', 'f1100000-0000-4000-8000-000000000003', 'f1600000-0000-4000-8000-000000000002',
   'wk1_cgK7HfB-vZe4J92nMHCJooQ1tyR_qwnhJ2Tk_vGP6dg', 'set_logged', 'f1600000-0000-4000-8000-0000000000a1',
   '2026-12-01T05:35:00.000Z', 2, '{"exercise_ref": "opengym:barbell-back-squat", "reps": 5, "weight_kg": 60}', 2),
  ('f1700000-0000-4000-8000-000000000003', 'f1aaaaaa-0000-4000-8000-000000000001', 'f1100000-0000-4000-8000-000000000003', 'f1600000-0000-4000-8000-000000000003',
   'wk1_uPodSUVLf1zjMNce_OP0l-Wcan-s2IiE09ek6-CuHPM', 'session_finished', 'f1600000-0000-4000-8000-0000000000a1',
   '2026-12-01T06:10:00.000Z', 3, '{}', 3),
  ('f2700000-0000-4000-8000-000000000001', 'f2bbbbbb-0000-4000-8000-000000000001', 'f2100000-0000-4000-8000-000000000003', 'f2600000-0000-4000-8000-000000000001',
   'wk1_XTIdIcWgNNjtOs8xOGozW0W9hsRusACxQRuvpn5RwwA', 'session_started', 'f2600000-0000-4000-8000-0000000000a1',
   '2026-12-01T05:30:00.000Z', 1, '{"title": "Rehearsal session"}', 1),
  ('f2700000-0000-4000-8000-000000000002', 'f2bbbbbb-0000-4000-8000-000000000001', 'f2100000-0000-4000-8000-000000000003', 'f2600000-0000-4000-8000-000000000002',
   'wk1_GEbGGQXwk6l0f3lh6GlCvhkwvQjWupbsy4J_LMuefyU', 'set_logged', 'f2600000-0000-4000-8000-0000000000a1',
   '2026-12-01T05:35:00.000Z', 2, '{"exercise_ref": "opengym:barbell-back-squat", "reps": 5, "weight_kg": 60}', 2),
  ('f2700000-0000-4000-8000-000000000003', 'f2bbbbbb-0000-4000-8000-000000000001', 'f2100000-0000-4000-8000-000000000003', 'f2600000-0000-4000-8000-000000000003',
   'wk1_EGdamSD17VuvL5dvQeWO7P3u3x4IQUb-CXQ6Ps5nFik', 'session_finished', 'f2600000-0000-4000-8000-0000000000a1',
   '2026-12-01T06:10:00.000Z', 3, '{}', 3);

-- ---------------------------------------------------------------------------
-- Check-in history through the real decision function (one granted and two
-- denied scans per gym), so the receptionist feed, the audit trail and the
-- pilot metrics have data. Challenge nonces are fixed (rehearsal only).
-- ---------------------------------------------------------------------------
do $$
declare
  v_scan record;
  v_out record;
begin
  for v_scan in
    select * from (values
      (1, 'f1aaaaaa-0000-4000-8000-000000000001'::uuid, 'f1500000-0000-4000-8000-000000000001'::uuid, 'f1000000-0000-4000-8000-000000000002'::uuid,
          'f1000000-0000-4000-8000-000000000003'::uuid, 'ready-r1',      'granted', null),
      (2, 'f1aaaaaa-0000-4000-8000-000000000001', 'f1500000-0000-4000-8000-000000000001', 'f1000000-0000-4000-8000-000000000002',
          'f1000000-0000-4000-8000-000000000004', 'lapsed-r1',     'denied',  'entitlement_expired'),
      (3, 'f1aaaaaa-0000-4000-8000-000000000001', 'f1500000-0000-4000-8000-000000000001', 'f1000000-0000-4000-8000-000000000002',
          'f1000000-0000-4000-8000-000000000005', 'pending-new-r1', 'denied', 'device_pending_approval'),
      (4, 'f2bbbbbb-0000-4000-8000-000000000001', 'f2500000-0000-4000-8000-000000000001', 'f2000000-0000-4000-8000-000000000002',
          'f2000000-0000-4000-8000-000000000003', 'ready-r2',      'granted', null),
      (5, 'f2bbbbbb-0000-4000-8000-000000000001', 'f2500000-0000-4000-8000-000000000001', 'f2000000-0000-4000-8000-000000000002',
          'f2000000-0000-4000-8000-000000000004', 'lapsed-r2',     'denied',  'entitlement_expired'),
      (6, 'f2bbbbbb-0000-4000-8000-000000000001', 'f2500000-0000-4000-8000-000000000001', 'f2000000-0000-4000-8000-000000000002',
          'f1000000-0000-4000-8000-000000000003', 'ready-r1',      'denied',  'tenant_mismatch')
    ) as t(n, gym_id, desk_id, staff_id, member_id, device_label, expect_decision, expect_reason)
    order by n
  loop
    perform private.access_issue_challenge(v_scan.gym_id, v_scan.desk_id,
      pg_temp.b64url_sha256('gymplus-access-challenge:gpc_rehearsal_scan_' || v_scan.n), 30, v_scan.staff_id);
    select * into v_out from private.access_check_in(v_scan.member_id,
      pg_temp.b64url_sha256('gymplus-access-challenge:gpc_rehearsal_scan_' || v_scan.n),
      pg_temp.device_hash(v_scan.device_label), 'rehearsal-scan-key-' || lpad(v_scan.n::text, 4, '0'), null);
    if v_out.decision is distinct from v_scan.expect_decision or v_out.reason is distinct from v_scan.expect_reason then
      raise exception 'rehearsal seed scan % decided %/% (expected %/%)',
        v_scan.n, v_out.decision, v_out.reason, v_scan.expect_decision, v_scan.expect_reason;
    end if;
  end loop;
end
$$;

-- Neon Auth stand-in rows (db/tests/test_shim.sql) for every fixture identity: verified
-- email, no password, as an email-code sign-up would leave them (ADR 0006 §3).
insert into neon_auth."user" (id, email, "emailVerified")
select id, email, true from auth.users on conflict (id) do nothing;
