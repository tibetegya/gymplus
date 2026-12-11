// SERVER-ONLY. Public gym presentation (directory, join preview) and the
// mapping from the client's gym selector (slug) to an authorised tenant scope.
import type { ClientBase, Pool } from 'pg';
import { GYM_SLUG_PATTERN, sanitizeTheme, type GymTheme } from '../../domain/onboarding.ts';
import { withCaller } from '../db-context.ts';
import { resolveTenantScope, TenantAccessError, type TenantDenialReason, type TenantScope } from '../tenant-scope.ts';
import { audit } from './common.ts';

/** What anyone may learn about a gym before joining. No ids, no member data. */
export interface PublicGymProfile {
  slug: string;
  name: string;
  neighborhood: string | null;
  city: string;
  theme: GymTheme;
  joinMode: 'open' | 'qr_only';
}

interface GymRow {
  slug: string;
  name: string;
  neighborhood: string | null;
  city: string;
  theme_config: unknown;
  directory_join_enabled: boolean | null;
}

const toPublic = (r: GymRow): PublicGymProfile => ({
  slug: r.slug,
  name: r.name,
  neighborhood: r.neighborhood,
  city: r.city,
  theme: sanitizeTheme(r.theme_config),
  joinMode: r.directory_join_enabled ? 'open' : 'qr_only',
});

const PUBLIC_COLUMNS = `g.slug, g.name, g.neighborhood, g.city, g.theme_config, s.directory_join_enabled`;

/** `c` must run as service_role. */
export async function publicGymProfile(c: ClientBase, gymId: string): Promise<PublicGymProfile | null> {
  const { rows } = await c.query<GymRow>(
    `select ${PUBLIC_COLUMNS} from public.gyms g left join public.gym_onboarding_settings s on s.gym_id = g.id
      where g.id = $1 and g.active`,
    [gymId],
  );
  return rows[0] ? toPublic(rows[0]) : null;
}

/** Listed, active gyms only. `c` must run as service_role. */
export async function directoryGymBySlug(c: ClientBase, slug: unknown): Promise<(PublicGymProfile & { gymId: string }) | null> {
  if (typeof slug !== 'string' || !GYM_SLUG_PATTERN.test(slug) || slug.length > 80) return null;
  const { rows } = await c.query<GymRow & { id: string }>(
    `select g.id, ${PUBLIC_COLUMNS} from public.gyms g join public.gym_onboarding_settings s on s.gym_id = g.id
      where g.slug = $1 and g.active and s.directory_listed`,
    [slug],
  );
  const row = rows[0];
  return row ? { ...toPublic(row), gymId: row.id } : null;
}

/** Directory search over listed, active gyms by name / neighborhood / city. */
export async function searchDirectory(c: ClientBase, query: string): Promise<PublicGymProfile[]> {
  const pattern = `%${query.replace(/[\\%_]/g, (ch) => `\\${ch}`)}%`;
  const { rows } = await c.query<GymRow>(
    `select ${PUBLIC_COLUMNS} from public.gyms g join public.gym_onboarding_settings s on s.gym_id = g.id
      where g.active and s.directory_listed
        and (g.name ilike $1 or g.neighborhood ilike $1 or g.city ilike $1 or g.slug ilike $1)
      order by g.name limit 20`,
    [pattern],
  );
  return rows.map(toPublic);
}

export interface ResolvedScope extends TenantScope {
  slug: string;
}

/**
 * Turns the untrusted gym selector (slug header) into a tenant scope. The slug
 * is looked up under the caller's own RLS, so a gym they do not belong to is
 * indistinguishable from one that does not exist. Denials are audited.
 */
export async function resolveScopeBySlug(pool: Pool, userId: string, slug: string | null | undefined): Promise<ResolvedScope> {
  const client = await pool.connect();
  const onDenied = async (reason: TenantDenialReason) => {
    await audit(pool, {
      gymId: null,
      actorUserId: userId,
      action: 'tenant.access_denied',
      result: 'denied',
      reason,
      metadata: { requested_gym: typeof slug === 'string' ? slug.slice(0, 80) : null },
    });
  };
  const asUser = <R extends Record<string, unknown>>(sql: string, params: unknown[]) =>
    withCaller(client, { kind: 'user', userId }, async (c) => (await c.query<R>(sql, params)).rows, { rollback: true });
  try {
    let requestedGymId: string | undefined;
    if (slug) {
      const found = await asUser<{ id: string }>(`select id from public.gyms where slug = $1`, [slug]);
      if (!found[0]) {
        await onDenied('not_a_member_of_requested_gym');
        throw new TenantAccessError('not_a_member_of_requested_gym');
      }
      requestedGymId = found[0].id;
    }
    const scope = await resolveTenantScope(client, userId, { requestedGymId, onDenied });
    const own = await asUser<{ slug: string }>(`select slug from public.gyms where id = $1`, [scope.gymId]);
    return { ...scope, slug: own[0]!.slug };
  } finally {
    client.release();
  }
}
