// Exercise-media provenance contract. Code licence (openGym AGPL-3.0) does NOT
// cover exercise media; every media asset Gymplus ships must be listed in
// docs/licensing/exercise-media-inventory.json with an approved licence.
// See docs/licensing/OPENGYM_BOUNDARY.md.

export const MEDIA_SOURCES = ['custom_recorded', 'commissioned', 'licensed_third_party', 'public_domain'] as const;
export type MediaSource = (typeof MEDIA_SOURCES)[number];

export interface MediaInventoryEntry {
  id: string;
  exercise_ref: string;
  uri: string;
  sha256: string;
  source: MediaSource;
  creator: string;
  license: string;
  license_ref: string;
  commercial_use_approved: boolean;
  attribution: string | null;
  approved_by: string;
  approved_on: string;
}

export interface MediaInventory {
  schema_version: 1;
  entries: MediaInventoryEntry[];
}

/** Origins that are known NOT to be licensed for a commercial fork. */
const FORBIDDEN_ORIGINS = [/gym\s*visual/i, /opengym.*catalogue\/media/i, /catalogue\/media\//i];

export function validateMediaInventory(input: unknown): string[] {
  const errors: string[] = [];
  if (typeof input !== 'object' || input === null) return ['inventory must be an object'];
  const inv = input as Partial<MediaInventory>;
  if (inv.schema_version !== 1) errors.push('schema_version must be 1');
  if (!Array.isArray(inv.entries)) return [...errors, 'entries must be an array'];

  const ids = new Set<string>();
  inv.entries.forEach((e, i) => {
    const at = `entries[${i}]`;
    const str = (k: keyof MediaInventoryEntry) => typeof e?.[k] === 'string' && (e[k] as string).trim() !== '';
    for (const k of ['id', 'exercise_ref', 'uri', 'sha256', 'creator', 'license', 'license_ref', 'approved_by', 'approved_on'] as const) {
      if (!str(k)) errors.push(`${at}.${k} is required`);
    }
    if (!MEDIA_SOURCES.includes(e?.source)) errors.push(`${at}.source must be one of ${MEDIA_SOURCES.join(', ')}`);
    if (e?.commercial_use_approved !== true) errors.push(`${at} is not approved for commercial use`);
    if (str('sha256') && !/^[a-f0-9]{64}$/.test(e.sha256)) errors.push(`${at}.sha256 must be a lowercase hex SHA-256`);
    if (str('approved_on') && !/^\d{4}-\d{2}-\d{2}$/.test(e.approved_on)) errors.push(`${at}.approved_on must be YYYY-MM-DD`);
    if (e?.source === 'licensed_third_party' && !e.attribution) errors.push(`${at}.attribution is required for third-party media`);
    const origin = `${e?.uri ?? ''} ${e?.creator ?? ''} ${e?.license_ref ?? ''}`;
    if (FORBIDDEN_ORIGINS.some((re) => re.test(origin))) {
      errors.push(`${at} originates from openGym/Gym visual media, which is not licensed for Gymplus`);
    }
    if (str('id')) {
      if (ids.has(e.id)) errors.push(`${at}.id duplicates ${e.id}`);
      ids.add(e.id);
    }
  });
  return errors;
}
