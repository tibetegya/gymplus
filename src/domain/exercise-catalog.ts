// W3 exercise catalogue contract (client-safe). The PWA caches the response of
// GET /api/workouts/exercises for offline browsing.
import type { ExerciseMedia } from './exercise-media.ts';

/** Pinned upstream. Must equal docs/licensing/opengym.pin.json (checked by tests/unit/repo-boundaries.test.ts). */
export const OPENGYM_PIN = Object.freeze({
  repository: 'https://github.com/DuarteSantos8/openGym',
  tag: 'v1.4.6',
  commit: '97f0c91925106f505838e22e7cdc9ce49a323deb',
  license: 'AGPL-3.0-only',
});

/**
 * The published, modified openGym (AGPL §13 corresponding source). The catalogue is served only
 * when the deployed fork reports exactly this repository as its source. Must equal the `fork`
 * block of docs/licensing/opengym.pin.json.
 */
export const OPENGYM_FORK = Object.freeze({
  repository: 'https://github.com/tibetegya/opengym-gymplus',
  /** First published commit (provenance record); a deployment may serve a later commit of the same repository. */
  published_commit: 'a492f366c70ff8e89766659c4df5b5fa3396144e',
  license: 'AGPL-3.0-only',
});

export const OPENGYM_ATTRIBUTION =
  'Workout tracking is powered by a modified version of openGym — Copyright (C) 2026 Duarte Santos — licensed under the GNU AGPL v3.0.';

export interface CatalogExercise {
  /** Stable reference used in workout events (`opengym:<id>`). */
  ref: string;
  name: string;
  category: string | null;
  primary_muscles: string[];
  equipment: string[];
  instructions: string[];
  /** Licence of the exercise TEXT (AGPL-3.0 or MIT for ExerciseDB-derived text, per upstream). */
  text_license: string;
  /** Always Gymplus-approved media or the placeholder; never upstream media. */
  media: ExerciseMedia;
}

/** AGPL §13 / attribution block the UI shows on the catalogue and About screens. */
export interface CatalogSource {
  attribution: string;
  upstream: { repository: string; tag: string; commit: string; license: string };
  /** Corresponding source of the modified openGym module actually serving this catalogue. */
  modified_source_url: string;
  modified_source_commit: string;
}

export interface CatalogResponse {
  /** Content hash; also sent as the ETag. */
  version: string;
  source: CatalogSource;
  exercises: CatalogExercise[];
}
