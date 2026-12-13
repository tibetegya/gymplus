// SERVER-ONLY. The database URL carries a password for a role that can SET ROLE
// service_role (bypasses RLS); it must never reach a browser bundle, a
// NEXT_PUBLIC_* variable, a log line or an error message.
// ESLint forbids reading process.env or importing src/server/** from anywhere
// outside src/server (see eslint.config.mjs).

export interface ServerEnv {
  /** Branch Managed Neon Auth URL (public; issuer and JWKS derive from it). */
  readonly neonAuthBaseUrl: string;
  /** Opaque wrapper so the connection string is not printed by accident (toString/JSON/inspect). */
  readonly databaseUrl: SecretValue;
}

export class SecretValue {
  readonly #value: string;
  constructor(value: string) {
    this.#value = value;
  }
  reveal(): string {
    return this.#value;
  }
  toString(): string {
    return '[REDACTED]';
  }
  toJSON(): string {
    return '[REDACTED]';
  }
  [Symbol.for('nodejs.util.inspect.custom')](): string {
    return 'SecretValue([REDACTED])';
  }
}

export class ServerOnlyError extends Error {}

export function assertServerRuntime(): void {
  if (typeof (globalThis as { window?: unknown }).window !== 'undefined') {
    throw new ServerOnlyError('src/server modules must not run in a browser context');
  }
}

export function loadServerEnv(source: Record<string, string | undefined> = process.env): ServerEnv {
  assertServerRuntime();
  for (const name of Object.keys(source)) {
    if (/^NEXT_PUBLIC_.*(SERVICE|SECRET|DATABASE_URL)/i.test(name)) {
      throw new ServerOnlyError(`Refusing to start: ${name} would expose a server secret to the client bundle`);
    }
    // ADR 0006: Supabase is gone. A leftover setting means a half-migrated deployment.
    if (/^(NEXT_PUBLIC_)?SUPABASE_/.test(name) && source[name]) {
      throw new ServerOnlyError(`Refusing to start: ${name} is set, but Gymplus no longer uses Supabase (remove it; see OPERATIONS §2)`);
    }
  }
  const neonAuthBaseUrl = source.NEON_AUTH_BASE_URL?.trim().replace(/\/+$/, '');
  const databaseUrl = source.GYMPLUS_DATABASE_URL?.trim();
  if (!neonAuthBaseUrl) throw new ServerOnlyError('NEON_AUTH_BASE_URL is not set');
  if (!databaseUrl) throw new ServerOnlyError('GYMPLUS_DATABASE_URL is not set');
  if (!neonAuthBaseUrl.startsWith('https://')) throw new ServerOnlyError('NEON_AUTH_BASE_URL must be https');
  // The reception feed LISTENs; Neon's -pooler endpoint (PgBouncer, transaction mode) silently drops that.
  const dbHost = URL.canParse(databaseUrl) ? new URL(databaseUrl).hostname : '';
  if (/-pooler\./.test(dbHost)) throw new ServerOnlyError('GYMPLUS_DATABASE_URL must be the direct Neon endpoint, not the -pooler host (OPERATIONS §2)');
  return { neonAuthBaseUrl, databaseUrl: new SecretValue(databaseUrl) };
}
