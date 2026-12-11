// SERVER-ONLY. Gate for LIVE Google Places ingestion (P1, issue #6).
//
// A Places API key alone never enables live ingestion. Live use additionally
// requires an owner/legal sign-off recorded in the reviewed, committed file
// docs/leads/places-live-signoff.json (status "approved", every precondition
// in `covers` true, not expired) AND the deployment setting
// P1_PLACES_LIVE_SIGNOFF to that sign-off's reference. Until then the only
// usable source is StaticPlacesSource (fixtures): the safe default mode.
//
// The member pilot never loads this module; W1's loadServerEnv() does not read
// any Places setting.
import { readFileSync } from 'node:fs';
import { assertServerRuntime, SecretValue, ServerOnlyError } from '../env.ts';

/** Preconditions the sign-off must explicitly cover (see the P1 doc). */
export const LIVE_SIGNOFF_PRECONDITIONS = [
  'places_cache_30_day_retention',
  'terms_3_2_3_a_b_no_scraping_no_other_caching',
  'terms_3_2_3_c_derived_content_lead_list_use',
  'derived_score_inputs_retention',
  'uganda_dppa_2019_lawful_basis_and_pdpo_registration',
  'attribution_in_review_ui',
  'pg_cron_purge_job_verified',
] as const;

export const SIGNOFF_PATH = new URL('../../../docs/leads/places-live-signoff.json', import.meta.url);

export interface PlacesLiveSignoff {
  schema_version: number;
  status: string;
  reference: string | null;
  approved_by: string | null;
  approved_on: string | null;
  expires_on: string | null;
  covers: Record<string, boolean>;
}

export class PlacesLiveGateError extends ServerOnlyError {
  readonly problems: string[];
  constructor(problems: string[]) {
    super(`Live Places ingestion is not authorized: ${problems.join('; ')}`);
    this.problems = problems;
  }
}

/** Opaque proof that the gate passed. Only authorizeLivePlaces() can mint one. */
export interface PlacesLiveAuthorization {
  readonly reference: string;
  readonly apiKey: SecretValue;
}

const minted = new WeakSet<object>();

export function isPlacesLiveAuthorization(value: unknown): value is PlacesLiveAuthorization {
  return typeof value === 'object' && value !== null && minted.has(value);
}

const ISO_DATE = /^\d{4}-\d{2}-\d{2}$/;

/** Pure check of a sign-off record against the environment. Returns problems; empty means approved. */
export function signoffProblems(
  signoff: PlacesLiveSignoff,
  env: Record<string, string | undefined>,
  today: string,
): string[] {
  const problems: string[] = [];
  if (signoff.schema_version !== 1) problems.push('unsupported sign-off schema_version');
  if (signoff.status !== 'approved') problems.push(`sign-off status is "${signoff.status}", not "approved"`);
  if (!signoff.reference || !/^[A-Za-z0-9._:-]{3,64}$/.test(signoff.reference)) problems.push('sign-off reference missing');
  if (!signoff.approved_by) problems.push('approved_by missing');
  if (!signoff.approved_on || !ISO_DATE.test(signoff.approved_on) || signoff.approved_on > today) {
    problems.push('approved_on missing or in the future');
  }
  if (!signoff.expires_on || !ISO_DATE.test(signoff.expires_on) || signoff.expires_on <= today) {
    problems.push('sign-off expires_on missing or passed');
  }
  for (const item of LIVE_SIGNOFF_PRECONDITIONS) {
    if (signoff.covers?.[item] !== true) problems.push(`precondition not signed off: ${item}`);
  }
  const envRef = env.P1_PLACES_LIVE_SIGNOFF;
  if (!envRef) problems.push('P1_PLACES_LIVE_SIGNOFF is not set');
  else if (envRef !== signoff.reference) problems.push('P1_PLACES_LIVE_SIGNOFF does not match the committed sign-off reference');
  if (!env.GOOGLE_PLACES_API_KEY) problems.push('GOOGLE_PLACES_API_KEY is not set');
  for (const name of Object.keys(env)) {
    if (/^NEXT_PUBLIC_.*PLACES/i.test(name)) problems.push(`${name} would expose a Places setting to the client bundle`);
  }
  return problems;
}

export function authorizeLivePlaces(
  signoff: PlacesLiveSignoff,
  env: Record<string, string | undefined> = process.env,
  today: string = new Date().toISOString().slice(0, 10),
): PlacesLiveAuthorization {
  assertServerRuntime();
  const problems = signoffProblems(signoff, env, today);
  if (problems.length > 0) throw new PlacesLiveGateError(problems);
  const auth: PlacesLiveAuthorization = Object.freeze({
    reference: signoff.reference!,
    apiKey: new SecretValue(env.GOOGLE_PLACES_API_KEY!),
  });
  minted.add(auth);
  return auth;
}

/** Reads the committed sign-off file and authorizes, or throws PlacesLiveGateError. */
export function loadLivePlacesAuthorization(
  env: Record<string, string | undefined> = process.env,
  path: URL | string = SIGNOFF_PATH,
): PlacesLiveAuthorization {
  const signoff = JSON.parse(readFileSync(path, 'utf8')) as PlacesLiveSignoff;
  return authorizeLivePlaces(signoff, env);
}
