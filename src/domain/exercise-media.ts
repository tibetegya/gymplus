// W3 commercially safe exercise-media boundary (client-safe).
//
// openGym's code licence (AGPL-3.0) does NOT cover its exercise stills and
// animations (Gym visual, licensed to openGym only). Gymplus therefore never
// passes upstream media through: the catalogue adapter drops every upstream
// media field, and the only way an exercise gets a picture or clip is an
// ExerciseMediaProvider backed by the approved inventory
// (docs/licensing/exercise-media-inventory.json, validated by
// validateMediaInventory). Everything else gets the approved placeholder.
// See docs/licensing/OPENGYM_BOUNDARY.md §3 and docs/adr/0003-w3-workouts-media-offline-sync.md.
import { validateMediaInventory, type MediaInventory, type MediaInventoryEntry } from './media-inventory.ts';

export interface ApprovedMedia {
  kind: 'approved';
  asset_id: string;
  url: string;
  license: string;
  /** Text the UI must show next to the asset (required for licensed third-party media). */
  attribution: string | null;
}

/**
 * The approved placeholder: rendered entirely by the PWA from its own bundled,
 * Gymplus-owned assets (an exercise-category glyph plus the exercise name).
 * It carries no URL, so it cannot point at third-party media.
 */
export interface PlaceholderMedia {
  kind: 'placeholder';
  placeholder: 'exercise_glyph';
  reason: 'no_approved_media';
}

export type ExerciseMedia = ApprovedMedia | PlaceholderMedia;

export const PLACEHOLDER_MEDIA: PlaceholderMedia = Object.freeze({ kind: 'placeholder', placeholder: 'exercise_glyph', reason: 'no_approved_media' });

/** Provider interface: a commercial media library, custom recordings, etc. Returns null when nothing approved exists. */
export interface ExerciseMediaProvider {
  resolve(exerciseRef: string): ApprovedMedia | null;
}

/** Hosts and paths that are never acceptable as a media source, whatever an inventory says. */
const FORBIDDEN_MEDIA_URL = [/gym\s*visual/i, /gymvisual\.com/i, /catalogue\/media\//i, /opengym/i, /raw\.githubusercontent\.com/i];

export class MediaBoundaryError extends Error {}

/** Throws if a URL could be openGym / Gym visual media or is not https. */
export function assertApprovedMediaUrl(url: string): void {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    throw new MediaBoundaryError('media url is not a valid URL');
  }
  if (parsed.protocol !== 'https:' || parsed.username || parsed.password) throw new MediaBoundaryError('media url must be plain https');
  if (FORBIDDEN_MEDIA_URL.some((re) => re.test(url))) throw new MediaBoundaryError('media url points at unlicensed openGym/Gym visual media');
}

/**
 * Media provider backed by the approved inventory. Fails closed at startup:
 * an inventory that does not validate is refused as a whole. `toPublicUrl`
 * maps an inventory `uri` (e.g. `r2://gymplus-media/…`) to the https URL the
 * PWA loads (Gymplus-owned storage/CDN).
 */
export function createInventoryMediaProvider(inventory: unknown, toPublicUrl: (entry: MediaInventoryEntry) => string): ExerciseMediaProvider {
  const errors = validateMediaInventory(inventory);
  if (errors.length > 0) throw new MediaBoundaryError(`media inventory rejected: ${errors.join('; ')}`);
  const byExercise = new Map<string, ApprovedMedia>();
  for (const entry of (inventory as MediaInventory).entries) {
    if (byExercise.has(entry.exercise_ref)) continue; // first listed asset is the primary one
    const url = toPublicUrl(entry);
    assertApprovedMediaUrl(url);
    byExercise.set(entry.exercise_ref, {
      kind: 'approved',
      asset_id: entry.id,
      url,
      license: entry.license,
      attribution: entry.attribution,
    });
  }
  return { resolve: (ref) => byExercise.get(ref) ?? null };
}

/** The default until Gymplus licenses or records media: every exercise uses the placeholder. */
export const NO_APPROVED_MEDIA: ExerciseMediaProvider = { resolve: () => null };

export function mediaFor(provider: ExerciseMediaProvider, exerciseRef: string): ExerciseMedia {
  const approved = provider.resolve(exerciseRef);
  if (!approved) return PLACEHOLDER_MEDIA;
  assertApprovedMediaUrl(approved.url);
  return approved;
}
