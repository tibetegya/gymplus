// SERVER-ONLY. Authentication handoff from Managed Neon Auth (Better Auth,
// ADR 0006): the PWA signs in with Neon Auth, fetches its short-lived JWT and
// sends it as a Bearer token; the server verifies it and uses ONLY `sub` as the
// identity. Tenant, role and membership are never read from the token or the
// request — they are derived from gym_memberships (W1).
//
// Deployment contract (OPERATIONS §2):
//   NEON_AUTH_BASE_URL  required, the branch's Auth URL (…/neondb/auth).
//                       issuer = audience = its origin;
//                       JWKS   = `${NEON_AUTH_BASE_URL}/.well-known/jwks.json`
//                       (EdDSA / Ed25519, `kid` required; 15-minute tokens).
// Every token must carry iss, aud, role=authenticated, exp, a UUID sub and
// emailVerified=true, and must not be banned or anonymous. There is no
// shared-secret (HS256) path.
import { createPublicKey, verify as verifySignature, type KeyObject } from 'node:crypto';
import { assertServerRuntime, ServerOnlyError } from '../env.ts';

export interface AuthenticatedUser {
  userId: string;
}

export interface AuthVerifier {
  /** Resolves the bearer token to a user, or null when it is missing/invalid/expired. */
  verify(bearerToken: string): Promise<AuthenticatedUser | null>;
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

interface ParsedJwt {
  header: Record<string, unknown>;
  claims: Record<string, unknown>;
  signingInput: string;
  signature: Buffer;
}

function decodeJson(segment: string): Record<string, unknown> | null {
  try {
    const value: unknown = JSON.parse(Buffer.from(segment, 'base64url').toString('utf8'));
    return value !== null && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

function parseJwt(token: string): ParsedJwt | null {
  const parts = token.split('.');
  if (parts.length !== 3) return null;
  const [h, p, s] = parts as [string, string, string];
  const header = decodeJson(h);
  const claims = decodeJson(p);
  if (!header || !claims || !s) return null;
  return { header, claims, signingInput: `${h}.${p}`, signature: Buffer.from(s, 'base64url') };
}

export interface ClaimPolicy {
  /** Expected `iss`: the origin of NEON_AUTH_BASE_URL. Required. */
  issuer: string;
  /** Expected `aud`; defaults to the issuer (Neon Auth sets both to the Auth origin). */
  audience?: string;
  clockSkewSeconds?: number;
  now?: () => number;
}

function checkClaims(claims: Record<string, unknown>, policy: ClaimPolicy): AuthenticatedUser | null {
  const audience = policy.audience ?? policy.issuer;
  const skew = policy.clockSkewSeconds ?? 30;
  const now = (policy.now ?? (() => Date.now() / 1000))();
  if (claims.iss !== policy.issuer) return null;
  const aud = claims.aud;
  const audOk = aud === audience || (Array.isArray(aud) && aud.includes(audience));
  if (!audOk || claims.role !== 'authenticated' || claims.is_anonymous === true || claims.banned === true) return null;
  // Neon Auth puts `emailVerified` in every token. An unverified address may belong to someone else
  // (pre-registered with a password before the real owner ever signed in): fail closed.
  if (claims.emailVerified !== true) return null;
  if (typeof claims.exp !== 'number' || claims.exp + skew < now) return null;
  if (typeof claims.nbf === 'number' && claims.nbf - skew > now) return null;
  if (typeof claims.sub !== 'string' || !UUID.test(claims.sub)) return null;
  return { userId: claims.sub.toLowerCase() };
}

function requireIssuer(policy: ClaimPolicy): void {
  const origin = URL.canParse(policy.issuer) ? new URL(policy.issuer).origin : null;
  if (origin !== policy.issuer || !/^https:\/\/|^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/.test(origin)) {
    throw new ServerOnlyError('JWT issuer must be the https origin of NEON_AUTH_BASE_URL');
  }
}

export interface Jwk {
  kid?: string;
  kty?: string;
  alg?: string;
  crv?: string;
  use?: string;
  [k: string]: unknown;
}

export interface JwksVerifierOptions extends ClaimPolicy {
  /** Fetches the project JWKS (`{ keys: [...] }`). */
  fetchJwks: () => Promise<{ keys: Jwk[] }>;
  /** How long a fetched key set is trusted before refetching. */
  cacheSeconds?: number;
  /** Minimum interval between refetches triggered by an unknown `kid`. */
  refetchCooldownSeconds?: number;
}

// Neon Auth signs with EdDSA (Ed25519). Only that algorithm is accepted.
const ASYMMETRIC: Record<string, { kty: string; crv: string }> = {
  EdDSA: { kty: 'OKP', crv: 'Ed25519' },
};

/** Neon Auth signing keys via the branch JWKS, with key rotation. */
export function createJwksVerifier(options: JwksVerifierOptions): AuthVerifier {
  assertServerRuntime();
  requireIssuer(options);
  const clock = options.now ?? (() => Date.now() / 1000);
  const ttl = options.cacheSeconds ?? 600;
  const cooldown = options.refetchCooldownSeconds ?? 30;
  let keys = new Map<string, { key: KeyObject; alg: string }>();
  let fetchedAt = -Infinity;

  async function refresh(): Promise<void> {
    const set = await options.fetchJwks();
    const next = new Map<string, { key: KeyObject; alg: string }>();
    for (const jwk of set.keys ?? []) {
      if (typeof jwk.kid !== 'string' || jwk.use === 'enc') continue;
      const alg = typeof jwk.alg === 'string' ? jwk.alg : jwk.kty === 'OKP' ? 'EdDSA' : '';
      const spec = ASYMMETRIC[alg];
      if (!spec || jwk.kty !== spec.kty || jwk.crv !== spec.crv) continue;
      try {
        next.set(jwk.kid, { key: createPublicKey({ key: jwk as never, format: 'jwk' }), alg });
      } catch {
        // Malformed key: skip it rather than fail every request.
      }
    }
    keys = next;
    fetchedAt = clock();
  }

  async function keyFor(kid: string): Promise<{ key: KeyObject; alg: string } | undefined> {
    if (clock() - fetchedAt > ttl) await refresh().catch(() => undefined);
    let found = keys.get(kid);
    if (!found && clock() - fetchedAt > cooldown) {
      await refresh().catch(() => undefined);
      found = keys.get(kid);
    }
    return found;
  }

  return {
    async verify(token) {
      const jwt = parseJwt(token);
      if (!jwt) return null;
      const alg = jwt.header.alg;
      const kid = jwt.header.kid;
      if (typeof alg !== 'string' || !ASYMMETRIC[alg] || typeof kid !== 'string') return null;
      const entry = await keyFor(kid);
      if (!entry || entry.alg !== alg) return null;
      const ok = verifySignature(null, Buffer.from(jwt.signingInput), entry.key, jwt.signature);
      return ok ? checkClaims(jwt.claims, options) : null;
    },
  };
}

/** Builds the production verifier from the deployment contract above. */
export function loadAuthVerifier(
  source: Record<string, string | undefined> = process.env,
  fetchImpl: typeof fetch = fetch,
): AuthVerifier {
  const base = source.NEON_AUTH_BASE_URL?.trim().replace(/\/+$/, '');
  if (!base) throw new ServerOnlyError('NEON_AUTH_BASE_URL is not set');
  const jwksUrl = `${base}/.well-known/jwks.json`;
  return createJwksVerifier({
    issuer: new URL(base).origin,
    fetchJwks: async () => {
      const res = await fetchImpl(jwksUrl);
      if (!res.ok) throw new Error(`JWKS fetch failed: ${res.status}`);
      return (await res.json()) as { keys: Jwk[] };
    },
  });
}
