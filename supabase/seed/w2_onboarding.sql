-- W2 onboarding fixture, applied after two_gyms.sql.
--   Gym A (Kira Iron House): listed in the directory, open directory join,
--     switch limit 2 per 30 days.
--   Gym B (Ntinda Strength Lab): listed, directory join DISABLED (QR only),
--     switch limit 1 per 30 days.
-- Themes are made fully distinct (W1 seeded only primary_color). No join token
-- plaintext is seeded: tests and operators mint tokens through rotation.

update public.gyms
   set theme_config = '{"primary_color": "#10B981", "accent_color": "#064E3B", "logo_url": "https://cdn.gymplus.invalid/kira-iron-house/logo.png"}'
 where id = 'aaaaaaaa-0000-4000-8000-000000000001';
update public.gyms
   set theme_config = '{"primary_color": "#2563EB", "accent_color": "#F59E0B", "logo_url": "https://cdn.gymplus.invalid/ntinda-strength-lab/logo.png"}'
 where id = 'bbbbbbbb-0000-4000-8000-000000000001';

insert into public.gym_onboarding_settings
  (gym_id, directory_listed, directory_join_enabled, house_rules, device_switch_limit, device_switch_window_days)
values
  ('aaaaaaaa-0000-4000-8000-000000000001', true, true,
   '["Wipe equipment after use", "Re-rack your weights", "Show your Gymplus pass at reception"]', 2, 30),
  ('bbbbbbbb-0000-4000-8000-000000000001', true, false,
   '["Closed-toe shoes only", "Max 30 minutes per cardio machine"]', 1, 30);
