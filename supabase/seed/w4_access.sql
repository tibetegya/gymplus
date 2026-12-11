-- W4 reception fixture, applied after w2_onboarding.sql: one front desk per gym
-- (fixed ids so tests can name them) and a second, inactive desk in gym A.
insert into public.reception_desks (id, gym_id, label, active) values
  ('a5000000-0000-4000-8000-000000000001', 'aaaaaaaa-0000-4000-8000-000000000001', 'Front desk', true),
  ('a5000000-0000-4000-8000-000000000002', 'aaaaaaaa-0000-4000-8000-000000000001', 'Old side door', false),
  ('b5000000-0000-4000-8000-000000000001', 'bbbbbbbb-0000-4000-8000-000000000001', 'Front desk', true);
