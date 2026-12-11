// SERVER-ONLY. The service-role key bypasses RLS; it must never reach a browser
// bundle, a NEXT_PUBLIC_* variable, a log line or an error message.
// ESLint forbids reading process.env or importing src/server/** from anywhere
// outside src/server (see eslint.config.mjs).

export interface ServerEnv {
  readonly supabaseUrl: string;
  /** Opaque wrapper so the key is not printed by accident (toString/JSON/inspect). */
  readonly serviceRoleKey: SecretValue;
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
    if (/^NEXT_PUBLIC_.*(SERVICE|SECRET)/i.test(name)) {
      throw new ServerOnlyError(`Refusing to start: ${name} would expose a server secret to the client bundle`);
    }
  }
  const supabaseUrl = source.SUPABASE_URL ?? source.NEXT_PUBLIC_SUPABASE_URL;
  const key = source.SUPABASE_SERVICE_ROLE_KEY;
  if (!supabaseUrl) throw new ServerOnlyError('SUPABASE_URL is not set');
  if (!key) throw new ServerOnlyError('SUPABASE_SERVICE_ROLE_KEY is not set');
  return { supabaseUrl, serviceRoleKey: new SecretValue(key) };
}
