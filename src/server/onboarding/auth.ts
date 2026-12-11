// SERVER-ONLY. Authentication handoff from Supabase Auth (W1 identity model):
// the PWA signs in with Supabase Auth and sends its access token as a Bearer
// token; the server verifies it and uses ONLY `sub` as the identity. Tenant,
// role and membership are never read from the token or the request — they are
// derived from gym_memberships (W1).
//
// Deployment contract (see ADR 0002 §2):
//   SUPABASE_URL         required. issuer = `${SUPABASE_URL}/auth/v1`;
//                        JWKS   = `${SUPABASE_URL}/auth/v1/.well-known/jwks.json`
//                        (asymmetric signing keys: ES256 or RS256, `kid` required).
//   SUPABASE_JWT_SECRET  optional. Enables the LEGACY shared-secret (HS256) path
//                        only while a project still issues HS256 tokens; leave
//                        unset once signing keys are rotated in.
// Every token must carry iss, aud=authenticated, role=authenticated, exp, a
// UUID sub and must not be an anonymous session.
import { createHmac, createPublicKey, timingSafeEqual, verify as verifySignature, type KeyObject } from 'node:crypto';
import { assertServerRuntime, SecretValue, ServerOnlyError } from '../env.ts';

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
  /** Expected `iss`, e.g. https://<ref>.supabase.co/auth/v1. Required. */
  issuer: string;
  audience?: string;
  clockSkewSeconds?: number;
  now?: () => number;
}

function checkClaims(claims: Record<string, unknown>, policy: ClaimPolicy): AuthenticatedUser | null {
  const audience = policy.audience ?? 'authenticated';
  const skew = policy.clockSkewSeconds ?? 30;
  const now = (policy.now ?? (() => Date.now() / 1000))();
  if (claims.iss !== policy.issuer) return null;
  const aud = claims.aud;
  const audOk = aud === audience || (Array.isArray(aud) && aud.includes(audience));
  if (!audOk || claims.role !== 'authenticated' || claims.is_anonymous === true) return null;
  if (typeof claims.exp !== 'number' || claims.exp + skew < now) return null;
  if (typeof claims.nbf === 'number' && claims.nbf - skew > now) return null;
  if (typeof claims.sub !== 'string' || !UUID.test(claims.sub)) return null;
  return { userId: claims.sub.toLowerCase() };
}

function requireIssuer(policy: ClaimPolicy): void {
  if (!/^https?:\/\/.+\/auth\/v1$/.test(policy.issuer)) throw new ServerOnlyError('JWT issuer must be <SUPABASE_URL>/auth/v1');
}

/** Legacy Supabase shared-secret tokens (HS256). */
export function createHs256Verifier(secret: SecretValue, policy: ClaimPolicy): AuthVerifier {
  assertServerRuntime();
  requireIssuer(policy);
  return {
    async verify(token) {
      const jwt = parseJwt(token);
      if (!jwt || jwt.header.alg !== 'HS256') return null;
      const expected = createHmac('sha256', secret.reveal()).update(jwt.signingInput).digest();
      if (jwt.signature.length !== expected.length || !timingSafeEqual(jwt.signature, expected)) return null;
      return checkClaims(jwt.claims, policy);
    },
  };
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

const ASYMMETRIC: Record<string, { kty: string; crv?: string; dsaEncoding?: 'ieee-p1363' }> = {
  ES256: { kty: 'EC', crv: 'P-256', dsaEncoding: 'ieee-p1363' },
  RS256: { kty: 'RSA' },
};

/** Supabase asymmetric signing keys (ES256 / RS256) via the project JWKS, with key rotation. */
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
      const alg = typeof jwk.alg === 'string' ? jwk.alg : jwk.kty === 'EC' ? 'ES256' : 'RS256';
      const spec = ASYMMETRIC[alg];
      if (!spec || jwk.kty !== spec.kty || (spec.crv && jwk.crv !== spec.crv)) continue;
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
      const spec = ASYMMETRIC[alg]!;
      const ok = verifySignature(
        'sha256',
        Buffer.from(jwt.signingInput),
        spec.dsaEncoding ? { key: entry.key, dsaEncoding: spec.dsaEncoding } : entry.key,
        jwt.signature,
      );
      return ok ? checkClaims(jwt.claims, options) : null;
    },
  };
}

/** Routes by `alg`: asymmetric tokens to JWKS, HS256 only if the legacy verifier is configured. */
export function combineVerifiers(parts: { jwks?: AuthVerifier; hs256?: AuthVerifier }): AuthVerifier {
  return {
    async verify(token) {
      const alg = parseJwt(token)?.header.alg;
      if (alg === 'HS256') return parts.hs256 ? parts.hs256.verify(token) : null;
      return parts.jwks ? parts.jwks.verify(token) : null;
    },
  };
}

/** Builds the production verifier from the deployment contract above. */
export function loadAuthVerifier(
  source: Record<string, string | undefined> = process.env,
  fetchImpl: typeof fetch = fetch,
): AuthVerifier {
  const url = (source.SUPABASE_URL ?? source.NEXT_PUBLIC_SUPABASE_URL)?.replace(/\/+$/, '');
  if (!url) throw new ServerOnlyError('SUPABASE_URL is not set');
  const issuer = `${url}/auth/v1`;
  const jwks = createJwksVerifier({
    issuer,
    fetchJwks: async () => {
      const res = await fetchImpl(`${issuer}/.well-known/jwks.json`);
      if (!res.ok) throw new Error(`JWKS fetch failed: ${res.status}`);
      return (await res.json()) as { keys: Jwk[] };
    },
  });
  const legacy = source.SUPABASE_JWT_SECRET;
  return combineVerifiers({ jwks, hs256: legacy ? createHs256Verifier(new SecretValue(legacy), { issuer }) : undefined });
}
