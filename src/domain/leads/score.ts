// Explainable, deterministic lead qualification score (0–100).
// Every point is attributable to one named factor; the stored score_inputs
// carry matched/points/max per factor and a short non-content detail label,
// so a reviewer can see exactly why a lead scored what it did.
import type { NormalizedPlace } from './normalize.ts';

export const SCORE_VERSION = 'p1-v1';

export const TARGET_COUNTRY = 'UG';
/** Pilot catchment (Greater Kampala). Lower-case comparison. */
export const TARGET_LOCALITIES = ['kampala', 'wakiso', 'entebbe', 'mukono', 'kira', 'nansana', 'makindye ssabagabo'] as const;

const CORE_TYPES = new Set(['gym', 'fitness_center']);
const ADJACENT_TYPES = new Set(['sports_club', 'sports_complex', 'yoga_studio', 'sports_activity_location', 'athletic_field', 'swimming_pool']);

export type ScoreFactorKey = 'category' | 'operational' | 'reachable_phone' | 'website' | 'in_country' | 'in_catchment';

export interface ScoreFactor {
  key: ScoreFactorKey;
  matched: boolean;
  points: number;
  max: number;
  /** Category label (e.g. "core_fitness", "mobile"), never raw Places content. */
  detail: string;
}

export interface LeadScore {
  version: typeof SCORE_VERSION;
  score: number;
  disqualified: 'closed_permanently' | null;
  factors: ScoreFactor[];
}

function factor(key: ScoreFactorKey, max: number, points: number, detail: string): ScoreFactor {
  return { key, matched: points > 0, points, max, detail };
}

export function scoreLead(p: NormalizedPlace): LeadScore {
  const types = new Set([...(p.primaryType ? [p.primaryType] : []), ...p.types]);
  const core = [...types].some((t) => CORE_TYPES.has(t));
  const adjacent = !core && [...types].some((t) => ADJACENT_TYPES.has(t));

  const status = p.businessStatus;
  const locality = p.locality?.toLowerCase() ?? '';

  const factors: ScoreFactor[] = [
    factor('category', 30, core ? 30 : adjacent ? 15 : 0, core ? 'core_fitness' : adjacent ? 'adjacent_fitness' : 'other'),
    factor(
      'operational',
      20,
      status === 'OPERATIONAL' ? 20 : status === 'CLOSED_TEMPORARILY' ? 5 : 0,
      status ? status.toLowerCase() : 'unknown',
    ),
    factor('reachable_phone', 20, p.phoneE164 ? 20 : 0, p.phoneKind ?? (p.phoneIssue ? `unusable_${p.phoneIssue}` : 'none')),
    factor('website', 10, p.websiteUrl ? 10 : 0, p.websiteUrl ? 'present' : 'none'),
    factor('in_country', 10, p.countryCode === TARGET_COUNTRY ? 10 : 0, p.countryCode === TARGET_COUNTRY ? 'ug' : 'outside_or_unknown'),
    factor(
      'in_catchment',
      10,
      (TARGET_LOCALITIES as readonly string[]).includes(locality) ? 10 : 0,
      (TARGET_LOCALITIES as readonly string[]).includes(locality) ? 'greater_kampala' : 'outside_or_unknown',
    ),
  ];

  const disqualified = status === 'CLOSED_PERMANENTLY' ? 'closed_permanently' : null;
  const total = factors.reduce((sum, f) => sum + f.points, 0);
  return { version: SCORE_VERSION, score: disqualified ? 0 : total, disqualified, factors };
}

/** JSON stored in sales.leads.score_inputs. */
export function scoreInputsJson(s: LeadScore): { version: string; disqualified: string | null; factors: ScoreFactor[] } {
  return { version: s.version, disqualified: s.disqualified, factors: s.factors };
}
