// SERVER-ONLY. Loads the selected gym's configuration for the signed-in member
// AFTER tenant authorisation, entirely under the member's own RLS: if the
// scope were wrong, Postgres would return nothing rather than another tenant.
import type { Pool } from 'pg';
import {
  onboardingPlan,
  sanitizeHouseRules,
  sanitizeTheme,
  type DeviceTrustState,
  type GymTheme,
  type OnboardingPlan,
} from '../../domain/onboarding.ts';
import type { EntitlementStatus, GymRole } from '../../domain/states.ts';
import { OnboardingError, withUserRead } from './common.ts';
import { deviceTrustState } from './devices.ts';
import type { ResolvedScope } from './gyms.ts';

export interface GymHome {
  gym: { slug: string; name: string; neighborhood: string | null; city: string; theme: GymTheme; houseRules: string[] };
  role: GymRole;
  subscription: { status: EntitlementStatus | 'none'; planCode: string | null; expiresOn: string | null; grantsAccess: boolean };
  device: DeviceTrustState;
  onboarding: OnboardingPlan;
}

export async function loadGymHome(pool: Pool, userId: string, scope: ResolvedScope, deviceSecret: string | null | undefined): Promise<GymHome> {
  const data = await withUserRead(pool, userId, async (c) => {
    const gym = await c.query<{ slug: string; name: string; neighborhood: string | null; city: string; theme_config: unknown; house_rules: unknown }>(
      `select g.slug, g.name, g.neighborhood, g.city, g.theme_config, s.house_rules
         from public.gyms g left join public.gym_onboarding_settings s on s.gym_id = g.id
        where g.id = $1`,
      [scope.gymId],
    );
    const sub = await c.query<{ status: EntitlementStatus; plan_code: string; expires_on: string | null; live: boolean }>(
      `select status, plan_code, to_char(expires_on, 'YYYY-MM-DD') as expires_on,
              (status in ('active', 'grace') and current_date between starts_on and expires_on) as live
         from public.subscriptions where membership_id = $1
        order by (status in ('active', 'grace')) desc, updated_at desc limit 1`,
      [scope.membershipId],
    );
    const profile = await c.query<{ full_name: string | null }>(`select full_name from public.profiles where id = auth.uid()`);
    // RLS returns rows only to owners/admins; others simply see none.
    const token = await c.query(`select 1 from public.gym_join_tokens where gym_id = $1 and status = 'active'`, [scope.gymId]);
    return { gym: gym.rows[0], sub: sub.rows[0], fullName: profile.rows[0]?.full_name ?? null, hasToken: (token.rowCount ?? 0) > 0 };
  });
  if (!data.gym) throw new OnboardingError(403, 'not_a_member_of_requested_gym');
  const device = await deviceTrustState(pool, userId, scope, deviceSecret);
  const liveEntitlement = data.sub?.live ?? false;
  return {
    gym: {
      slug: data.gym.slug,
      name: data.gym.name,
      neighborhood: data.gym.neighborhood,
      city: data.gym.city,
      theme: sanitizeTheme(data.gym.theme_config),
      houseRules: sanitizeHouseRules(data.gym.house_rules),
    },
    role: scope.role,
    subscription: {
      status: data.sub?.status ?? 'none',
      planCode: data.sub?.plan_code ?? null,
      expiresOn: data.sub?.expires_on ?? null,
      grantsAccess: liveEntitlement,
    },
    device,
    onboarding: onboardingPlan(scope.role, {
      hasProfileName: Boolean(data.fullName?.trim()),
      deviceTrusted: device.state === 'trusted',
      hasLiveEntitlement: liveEntitlement,
      hasActiveJoinToken: data.hasToken,
    }),
  };
}

/** The caller's active gyms (gym picker). Only their own memberships, via RLS. */
export async function listMyGyms(pool: Pool, userId: string): Promise<{ slug: string; name: string; role: GymRole; theme: GymTheme }[]> {
  return withUserRead(pool, userId, async (c) => {
    const { rows } = await c.query<{ slug: string; name: string; role: GymRole; theme_config: unknown }>(
      `select g.slug, g.name, m.role, g.theme_config
         from public.gym_memberships m join public.gyms g on g.id = m.gym_id
        where m.user_id = auth.uid() and m.status = 'active'
          and m.starts_on <= current_date and (m.ends_on is null or m.ends_on >= current_date)
        order by g.name`,
    );
    return rows.map((r) => ({ slug: r.slug, name: r.name, role: r.role, theme: sanitizeTheme(r.theme_config) }));
  });
}
