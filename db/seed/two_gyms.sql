-- Reproducible two-gym fixture (fixed UUIDs, dates relative to current_date).
-- Gym A "Kira Iron House" and Gym B "Ntinda Strength Lab" coexist; every test
-- asserts that callers from one tenant cannot read or mutate the other.
--
-- Identities (auth.users.id):
--   a0..01 A owner      a0..02 A admin    a0..03 A staff     a0..04 A member (active)
--   a0..05 A member (expired entitlement)
--   b0..01 B owner      b0..02 B admin    b0..04 B member (active)
--   d0..01 dual: active member of A, ENDED member of B
--   c0..01 multi: active member of BOTH gyms (must pick a tenant explicitly)
--   e0..01 outsider: authenticated, no memberships
-- No real people, phone numbers or credentials are used.

insert into auth.users (id, email) values
  ('a0000000-0000-4000-8000-000000000001', 'owner.a@fixture.invalid'),
  ('a0000000-0000-4000-8000-000000000002', 'admin.a@fixture.invalid'),
  ('a0000000-0000-4000-8000-000000000003', 'staff.a@fixture.invalid'),
  ('a0000000-0000-4000-8000-000000000004', 'member.a@fixture.invalid'),
  ('a0000000-0000-4000-8000-000000000005', 'expired.a@fixture.invalid'),
  ('b0000000-0000-4000-8000-000000000001', 'owner.b@fixture.invalid'),
  ('b0000000-0000-4000-8000-000000000002', 'admin.b@fixture.invalid'),
  ('b0000000-0000-4000-8000-000000000004', 'member.b@fixture.invalid'),
  ('d0000000-0000-4000-8000-000000000001', 'dual@fixture.invalid'),
  ('c0000000-0000-4000-8000-000000000001', 'multi@fixture.invalid'),
  ('e0000000-0000-4000-8000-000000000001', 'outsider@fixture.invalid');

insert into public.profiles (id, full_name, phone_e164) values
  ('a0000000-0000-4000-8000-000000000001', 'Fixture Owner A',  '+256700000101'),
  ('a0000000-0000-4000-8000-000000000002', 'Fixture Admin A',  '+256700000102'),
  ('a0000000-0000-4000-8000-000000000003', 'Fixture Staff A',  '+256700000103'),
  ('a0000000-0000-4000-8000-000000000004', 'Fixture Member A', '+256700000104'),
  ('a0000000-0000-4000-8000-000000000005', 'Fixture Lapsed A', '+256700000105'),
  ('b0000000-0000-4000-8000-000000000001', 'Fixture Owner B',  '+256700000201'),
  ('b0000000-0000-4000-8000-000000000002', 'Fixture Admin B',  '+256700000202'),
  ('b0000000-0000-4000-8000-000000000004', 'Fixture Member B', '+256700000204'),
  ('d0000000-0000-4000-8000-000000000001', 'Fixture Dual',     '+256700000301'),
  ('c0000000-0000-4000-8000-000000000001', 'Fixture Multi',    '+256700000302'),
  ('e0000000-0000-4000-8000-000000000001', 'Fixture Outsider', '+256700000401');

insert into public.gyms (id, slug, name, neighborhood, tier, theme_config) values
  ('aaaaaaaa-0000-4000-8000-000000000001', 'kira-iron-house',     'Kira Iron House',     'Kira',
   'growth', '{"primary_color": "#10B981", "logo_url": ""}'),
  ('bbbbbbbb-0000-4000-8000-000000000001', 'ntinda-strength-lab', 'Ntinda Strength Lab', 'Ntinda',
   'essentials', '{"primary_color": "#2563EB", "logo_url": ""}');

insert into public.gym_memberships (id, gym_id, user_id, role, status, starts_on, ends_on) values
  ('a1000000-0000-4000-8000-000000000001', 'aaaaaaaa-0000-4000-8000-000000000001', 'a0000000-0000-4000-8000-000000000001', 'owner',  'active', current_date - 365, null),
  ('a1000000-0000-4000-8000-000000000002', 'aaaaaaaa-0000-4000-8000-000000000001', 'a0000000-0000-4000-8000-000000000002', 'admin',  'active', current_date - 200, null),
  ('a1000000-0000-4000-8000-000000000003', 'aaaaaaaa-0000-4000-8000-000000000001', 'a0000000-0000-4000-8000-000000000003', 'staff',  'active', current_date - 100, null),
  ('a1000000-0000-4000-8000-000000000004', 'aaaaaaaa-0000-4000-8000-000000000001', 'a0000000-0000-4000-8000-000000000004', 'member', 'active', current_date - 60,  null),
  ('a1000000-0000-4000-8000-000000000005', 'aaaaaaaa-0000-4000-8000-000000000001', 'a0000000-0000-4000-8000-000000000005', 'member', 'active', current_date - 90,  null),
  ('a1000000-0000-4000-8000-000000000006', 'aaaaaaaa-0000-4000-8000-000000000001', 'd0000000-0000-4000-8000-000000000001', 'member', 'active', current_date - 30,  null),
  ('b1000000-0000-4000-8000-000000000001', 'bbbbbbbb-0000-4000-8000-000000000001', 'b0000000-0000-4000-8000-000000000001', 'owner',  'active', current_date - 365, null),
  ('b1000000-0000-4000-8000-000000000002', 'bbbbbbbb-0000-4000-8000-000000000001', 'b0000000-0000-4000-8000-000000000002', 'admin',  'active', current_date - 200, null),
  ('b1000000-0000-4000-8000-000000000004', 'bbbbbbbb-0000-4000-8000-000000000001', 'b0000000-0000-4000-8000-000000000004', 'member', 'active', current_date - 60,  null),
  ('b1000000-0000-4000-8000-000000000006', 'bbbbbbbb-0000-4000-8000-000000000001', 'd0000000-0000-4000-8000-000000000001', 'member', 'ended',  current_date - 120, current_date - 1),
  ('a1000000-0000-4000-8000-000000000007', 'aaaaaaaa-0000-4000-8000-000000000001', 'c0000000-0000-4000-8000-000000000001', 'member', 'active', current_date - 10,  null),
  ('b1000000-0000-4000-8000-000000000007', 'bbbbbbbb-0000-4000-8000-000000000001', 'c0000000-0000-4000-8000-000000000001', 'trainer', 'active', current_date - 10, null);

insert into public.subscriptions (id, gym_id, membership_id, plan_code, status, starts_on, expires_on) values
  ('a2000000-0000-4000-8000-000000000004', 'aaaaaaaa-0000-4000-8000-000000000001', 'a1000000-0000-4000-8000-000000000004', 'monthly', 'active',  current_date - 10, current_date + 20),
  ('a2000000-0000-4000-8000-000000000005', 'aaaaaaaa-0000-4000-8000-000000000001', 'a1000000-0000-4000-8000-000000000005', 'monthly', 'expired', current_date - 35, current_date - 5),
  ('a2000000-0000-4000-8000-000000000006', 'aaaaaaaa-0000-4000-8000-000000000001', 'a1000000-0000-4000-8000-000000000006', 'monthly', 'active',  current_date - 5,  current_date + 25),
  ('b2000000-0000-4000-8000-000000000004', 'bbbbbbbb-0000-4000-8000-000000000001', 'b1000000-0000-4000-8000-000000000004', 'monthly', 'active',  current_date - 3,  current_date + 27),
  ('b2000000-0000-4000-8000-000000000006', 'bbbbbbbb-0000-4000-8000-000000000001', 'b1000000-0000-4000-8000-000000000006', 'monthly', 'cancelled', current_date - 60, current_date - 30);

insert into public.transactions (id, gym_id, membership_id, subscription_id, amount_ugx, payment_method, status, provider, provider_ref, recorded_by) values
  ('a3000000-0000-4000-8000-000000000001', 'aaaaaaaa-0000-4000-8000-000000000001', 'a1000000-0000-4000-8000-000000000004', 'a2000000-0000-4000-8000-000000000004', 150000, 'mtn_momo', 'paid',    'fixture_provider', 'FIXTURE-A-0001', null),
  ('a3000000-0000-4000-8000-000000000002', 'aaaaaaaa-0000-4000-8000-000000000001', 'a1000000-0000-4000-8000-000000000005', null,                                   150000, 'cash',     'pending', null, null, 'a0000000-0000-4000-8000-000000000003'),
  ('b3000000-0000-4000-8000-000000000001', 'bbbbbbbb-0000-4000-8000-000000000001', 'b1000000-0000-4000-8000-000000000004', 'b2000000-0000-4000-8000-000000000004', 120000, 'airtel_money', 'paid', 'fixture_provider', 'FIXTURE-B-0001', null),
  ('b3000000-0000-4000-8000-000000000002', 'bbbbbbbb-0000-4000-8000-000000000001', 'b1000000-0000-4000-8000-000000000006', 'b2000000-0000-4000-8000-000000000006', 120000, 'cash',     'refunded', null, null, 'b0000000-0000-4000-8000-000000000002');

insert into public.device_registrations (id, gym_id, membership_id, label, device_key_hash, status) values
  ('a4000000-0000-4000-8000-000000000004', 'aaaaaaaa-0000-4000-8000-000000000001', 'a1000000-0000-4000-8000-000000000004', 'Fixture phone A', 'fixtureDeviceHashA0000004', 'trusted'),
  ('b4000000-0000-4000-8000-000000000004', 'bbbbbbbb-0000-4000-8000-000000000001', 'b1000000-0000-4000-8000-000000000004', 'Fixture phone B', 'fixtureDeviceHashB0000004', 'pending');

-- Neon Auth stand-in rows (db/tests/test_shim.sql) for every fixture identity: verified
-- email, no password, as an email-code sign-up would leave them (ADR 0006 §3).
insert into neon_auth."user" (id, email, "emailVerified")
select id, email, true from auth.users on conflict (id) do nothing;
