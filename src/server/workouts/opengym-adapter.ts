// SERVER-ONLY. Proprietary side of the openGym boundary: a REST client for the
// separately deployed, AGPL-licensed Gymplus fork of openGym (pinned upstream
// v1.4.6 @ 97f0c919…). No openGym source is imported, copied or vendored here;
// the two sides share only the small JSON contract below (docs/adr/0003).
//
// Fork contract (implemented in the public AGPL fork, consumed here):
//   GET {base}/gymplus/v1/meta       -> { upstream_tag, upstream_commit, source_url, source_commit }
//   GET {base}/gymplus/v1/exercises  -> { exercises: [{ id, name, category?, primaryMuscles?, equipment?,
//                                                       instructions?, textSource?, ...ignored }] }
//
// Guarantees enforced on this side, whatever the fork returns:
//   * the fork must report the pinned upstream commit, else the catalogue is unavailable (fail closed);
//   * only whitelisted TEXT fields are mapped; every upstream media field (images, gifs, videos,
//     `catalogue/media/...` paths) is dropped, and free text containing a URL or media path is dropped;
//   * media comes only from the ExerciseMediaProvider (approved inventory) or is the placeholder.
import { createHash } from 'node:crypto';
import { canonicalJson } from '../../domain/workouts.ts';
import { OPENGYM_ATTRIBUTION, OPENGYM_FORK, OPENGYM_PIN, type CatalogExercise, type CatalogResponse } from '../../domain/exercise-catalog.ts';
import { mediaFor, NO_APPROVED_MEDIA, type ExerciseMediaProvider } from '../../domain/exercise-media.ts';

export interface ExerciseCatalogProvider {
  /** Throws CatalogUnavailableError when the catalogue cannot be served safely. */
  catalog(): Promise<CatalogResponse>;
}

export class CatalogUnavailableError extends Error {
  readonly reason: 'fork_unreachable' | 'pin_mismatch' | 'source_mismatch' | 'invalid_fork_response';
  constructor(reason: CatalogUnavailableError['reason']) {
    super(`exercise catalogue unavailable: ${reason}`);
    this.reason = reason;
  }
}

export interface OpenGymAdapterOptions {
  /** Base URL of the deployed AGPL fork (internal network). */
  baseUrl: string;
  media?: ExerciseMediaProvider;
  fetch?: typeof globalThis.fetch;
  cacheTtlMs?: number;
  timeoutMs?: number;
  now?: () => number;
  /** Expected upstream commit; defaults to the repository pin. Exists only so tests can prove the check. */
  expectedCommit?: string;
  /** Expected modified-source repository; defaults to the published fork (OPENGYM_FORK). */
  expectedSourceUrl?: string;
}

const ID = /^[a-z0-9][a-z0-9._-]{0,63}$/i;
const MAX_EXERCISES = 5000;
const FORBIDDEN_TEXT = /catalogue\/media\/|gym\s*visual|gymvisual/i;
const URL_LIKE = /\b(?:https?|ftp|data|r2|s3):|www\./i;

const cleanText = (v: unknown, max: number): string | null => {
  if (typeof v !== 'string') return null;
  // Free text that links or points anywhere (e.g. at upstream media) is dropped, not rewritten.
  if (URL_LIKE.test(v) || FORBIDDEN_TEXT.test(v)) return null;
  const t = v.replace(/\s+/g, ' ').trim();
  if (!t) return null;
  return t.slice(0, max);
};

const cleanList = (v: unknown, maxItems: number, maxLen: number): string[] =>
  Array.isArray(v) ? v.map((x) => cleanText(x, maxLen)).filter((x): x is string => x !== null).slice(0, maxItems) : [];

/** Maps one upstream exercise to the Gymplus contract. Returns null for entries that cannot be mapped safely. */
export function mapOpenGymExercise(raw: unknown, media: ExerciseMediaProvider): CatalogExercise | null {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const r = raw as Record<string, unknown>;
  const id = typeof r.id === 'string' || typeof r.id === 'number' ? String(r.id).toLowerCase() : '';
  const name = cleanText(r.name, 120);
  if (!ID.test(id) || !name) return null;
  const ref = `opengym:${id}`;
  return {
    ref,
    name,
    category: cleanText(r.category, 60),
    primary_muscles: cleanList(r.primaryMuscles, 12, 60),
    equipment: cleanList(r.equipment, 8, 60),
    instructions: cleanList(r.instructions, 20, 500),
    // Upstream NOTICE: ExerciseDB-derived text is MIT; openGym's own text is AGPL-3.0.
    text_license: r.textSource === 'exercisedb' ? 'MIT' : 'AGPL-3.0-only',
    media: mediaFor(media, ref),
  };
}

export function createOpenGymCatalogProvider(options: OpenGymAdapterOptions): ExerciseCatalogProvider {
  const doFetch = options.fetch ?? globalThis.fetch;
  const media = options.media ?? NO_APPROVED_MEDIA;
  const ttl = options.cacheTtlMs ?? 10 * 60_000;
  const timeout = options.timeoutMs ?? 5_000;
  const now = options.now ?? Date.now;
  const expectedCommit = options.expectedCommit ?? OPENGYM_PIN.commit;
  const expectedSourceUrl = options.expectedSourceUrl ?? OPENGYM_FORK.repository;
  let cached: { at: number; value: CatalogResponse } | null = null;

  async function getJson(path: string): Promise<Record<string, unknown>> {
    let res: Response;
    try {
      res = await doFetch(new URL(path, options.baseUrl), { headers: { accept: 'application/json' }, signal: AbortSignal.timeout(timeout) });
    } catch {
      throw new CatalogUnavailableError('fork_unreachable');
    }
    if (!res.ok) throw new CatalogUnavailableError('fork_unreachable');
    const body = (await res.json().catch(() => null)) as unknown;
    if (body === null || typeof body !== 'object' || Array.isArray(body)) throw new CatalogUnavailableError('invalid_fork_response');
    return body as Record<string, unknown>;
  }

  async function load(): Promise<CatalogResponse> {
    const meta = await getJson('/gymplus/v1/meta');
    if (meta.upstream_commit !== expectedCommit) throw new CatalogUnavailableError('pin_mismatch');
    const sourceUrl = typeof meta.source_url === 'string' ? meta.source_url : '';
    const sourceCommit = typeof meta.source_commit === 'string' && /^[0-9a-f]{40}$/.test(meta.source_commit) ? meta.source_commit : '';
    let parsedSource: URL | null;
    try {
      parsedSource = new URL(sourceUrl);
    } catch {
      parsedSource = null;
    }
    // AGPL §13: members must be offered the modified source; refuse to serve without it.
    if (!parsedSource || parsedSource.protocol !== 'https:' || !sourceCommit) throw new CatalogUnavailableError('invalid_fork_response');
    // The source link members see must be the published fork, not whatever a deployment claims.
    if (sourceUrl.replace(/\/+$/, '') !== expectedSourceUrl) throw new CatalogUnavailableError('source_mismatch');

    const list = await getJson('/gymplus/v1/exercises');
    if (!Array.isArray(list.exercises) || list.exercises.length > MAX_EXERCISES) throw new CatalogUnavailableError('invalid_fork_response');
    const seen = new Set<string>();
    const exercises: CatalogExercise[] = [];
    for (const raw of list.exercises) {
      const mapped = mapOpenGymExercise(raw, media);
      if (!mapped || seen.has(mapped.ref)) continue;
      seen.add(mapped.ref);
      exercises.push(mapped);
    }
    exercises.sort((a, b) => (a.ref < b.ref ? -1 : 1));
    const source = {
      attribution: OPENGYM_ATTRIBUTION,
      upstream: { repository: OPENGYM_PIN.repository, tag: OPENGYM_PIN.tag, commit: OPENGYM_PIN.commit, license: OPENGYM_PIN.license },
      modified_source_url: expectedSourceUrl,
      modified_source_commit: sourceCommit,
    };
    const version = createHash('sha256').update(canonicalJson({ source, exercises })).digest('base64url').slice(0, 22);
    return { version, source, exercises };
  }

  return {
    async catalog() {
      if (cached && now() - cached.at < ttl) return cached.value;
      const value = await load();
      cached = { at: now(), value };
      return value;
    },
  };
}

/** Fixed in-process catalogue (tests, local development without the fork). Same mapping and media rules. */
export function createStaticCatalogProvider(
  exercises: unknown[],
  meta: { source_url: string; source_commit: string },
  media: ExerciseMediaProvider = NO_APPROVED_MEDIA,
): ExerciseCatalogProvider {
  const fakeFetch: typeof globalThis.fetch = async (input) => {
    const path = new URL(String(input instanceof Request ? input.url : input)).pathname;
    const body = path.endsWith('/meta')
      ? { upstream_tag: OPENGYM_PIN.tag, upstream_commit: OPENGYM_PIN.commit, ...meta }
      : { exercises };
    return new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json' } });
  };
  return createOpenGymCatalogProvider({ baseUrl: 'http://opengym.internal.invalid', fetch: fakeFetch, media });
}

/**
 * Production wiring: `OPENGYM_FORK_URL` is the internal base URL of the deployed fork's
 * `gymplus/` catalogue service (server-only; never sent to clients).
 */
export function createCatalogProviderFromEnv(
  env: Record<string, string | undefined> = process.env,
  options: Omit<OpenGymAdapterOptions, 'baseUrl'> = {},
): ExerciseCatalogProvider {
  const baseUrl = env.OPENGYM_FORK_URL;
  if (!baseUrl) throw new Error('OPENGYM_FORK_URL is not set');
  const parsed = new URL(baseUrl);
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') throw new Error('OPENGYM_FORK_URL must be http(s)');
  return createOpenGymCatalogProvider({ ...options, baseUrl: parsed.toString() });
}
