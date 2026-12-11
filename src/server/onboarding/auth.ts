// SERVER-ONLY. Authentication handoff from Supabase Auth (W1 identity model):
// the PWA signs in with Supabase Auth and sends its access token as a Bearer
// token; the server verifies it and uses ONLY `sub` as the identity. Tenant,
// role and membership are never read from the token or the request — they are
// derived from gym_memberships (W1).
import { createHmac, timingSafeEqual } from 'node:crypto';
import { assertServerRuntime, SecretValue, ServerOnlyError } from '../env.ts';

export interface AuthenticatedUser {
  userId: string;
}

export interface AuthVerifier {
  /** Resolves the bearer token to a user, or null when it is missing/invalid/expired. */
  verify(bearerToken: string): Promise<AuthenticatedUser | null>;
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function decodeJson(segment: string): Record<string, unknown> | null {
  try {
    const value: unknown = JSON.parse(Buffer.from(segment, 'base64url').toString('utf8'));
    return value !== null && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

export interface Hs256VerifierOptions {
  audience?: string;
  clockSkewSeconds?: number;
  now?: () => number;
}

/**
 * Verifies Supabase Auth access tokens signed with the project's JWT secret
 * (HS256). Rejects anonymous sessions, non-`authenticated` roles, wrong
 * audience, expired tokens and any other algorithm. Projects on asymmetric
 * signing keys plug in a JWKS-backed AuthVerifier with the same contract.
 */
export function createHs256Verifier(secret: SecretValue, options: Hs256VerifierOptions = {}): AuthVerifier {
  assertServerRuntime();
  const audience = options.audience ?? 'authenticated';
  const skew = options.clockSkewSeconds ?? 30;
  const now = options.now ?? (() => Date.now() / 1000);
  return {
    async verify(token) {
      const parts = token.split('.');
      if (parts.length !== 3) return null;
      const [h, p, s] = parts as [string, string, string];
      const header = decodeJson(h);
      if (!header || header.alg !== 'HS256') return null;
      const expected = createHmac('sha256', secret.reveal()).update(`${h}.${p}`).digest();
      const given = Buffer.from(s, 'base64url');
      if (given.length !== expected.length || !timingSafeEqual(given, expected)) return null;
      const claims = decodeJson(p);
      if (!claims) return null;
      const aud = claims.aud;
      const audOk = aud === audience || (Array.isArray(aud) && aud.includes(audience));
      if (!audOk || claims.role !== 'authenticated' || claims.is_anonymous === true) return null;
      if (typeof claims.exp !== 'number' || claims.exp + skew < now()) return null;
      if (typeof claims.nbf === 'number' && claims.nbf - skew > now()) return null;
      if (typeof claims.sub !== 'string' || !UUID.test(claims.sub)) return null;
      return { userId: claims.sub.toLowerCase() };
    },
  };
}

/** Loads the verifier from SUPABASE_JWT_SECRET (server-only). */
export function loadAuthVerifier(source: Record<string, string | undefined> = process.env): AuthVerifier {
  const raw = source.SUPABASE_JWT_SECRET;
  if (!raw) throw new ServerOnlyError('SUPABASE_JWT_SECRET is not set');
  return createHs256Verifier(new SecretValue(raw));
}
