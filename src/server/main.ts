// SERVER-ONLY. `npm start`: reads the deployment environment, builds the app
// (src/server/http.ts) and listens. Configuration is documented in
// docs/runbooks/OPERATIONS.md §2 and §12; every required value fails fast.
import { createServer } from 'node:http';
import pg from 'pg';
import { createReceptionFeed } from './access/feed.ts';
import { loadPassKey } from './access/config.ts';
import { assertServerRuntime, ServerOnlyError } from './env.ts';
import { createApp } from './http.ts';
import { createObservability } from './observability.ts';
import { loadAuthVerifier } from './onboarding/auth.ts';
import { CatalogUnavailableError, createCatalogProviderFromEnv, type ExerciseCatalogProvider } from './workouts/opengym-adapter.ts';

export function readConfig(env: Record<string, string | undefined> = process.env) {
  assertServerRuntime();
  const need = (name: string): string => {
    const value = env[name]?.trim();
    if (!value) throw new ServerOnlyError(`${name} is not set`);
    return value;
  };
  const int = (name: string, fallback: number): number => {
    const value = Number(env[name] ?? fallback);
    if (!Number.isInteger(value) || value < 0 || value > 65535) throw new ServerOnlyError(`${name} must be an integer`);
    return value;
  };
  const appOrigin = new URL(need('APP_ORIGIN')).origin;
  if (!appOrigin.startsWith('https://') && !/^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/.test(appOrigin)) {
    throw new ServerOnlyError('APP_ORIGIN must be https (http only for localhost)');
  }
  return {
    databaseUrl: need('GYMPLUS_DATABASE_URL'),
    supabaseUrl: need('SUPABASE_URL').replace(/\/+$/, ''),
    // Public by design (Supabase anon key): the browser uses it for Auth sign-in only.
    supabaseAnonKey: env.SUPABASE_ANON_KEY?.trim() || need('NEXT_PUBLIC_SUPABASE_ANON_KEY'),
    appOrigin,
    host: env.HOST ?? '0.0.0.0',
    port: int('PORT', 8080),
    metricsHost: env.METRICS_HOST ?? '127.0.0.1',
    metricsPort: int('METRICS_PORT', 9464),
    trustedProxyHops: int('TRUSTED_PROXY_HOPS', 0),
  };
}

/** OPENGYM_FORK_URL unset -> no catalogue (503 catalog_unavailable); logging still works (OPERATIONS §4). */
export function catalogFromEnv(env: Record<string, string | undefined> = process.env): ExerciseCatalogProvider {
  if (env.OPENGYM_FORK_URL) return createCatalogProviderFromEnv(env);
  return { catalog: async () => { throw new CatalogUnavailableError('fork_unreachable'); } };
}

async function main(): Promise<void> {
  const config = readConfig();
  const obs = createObservability();
  const pool = new pg.Pool({ connectionString: config.databaseUrl, max: 10 });
  pool.on('error', obs.unexpectedError('pool'));
  // LISTEN needs a direct or session-mode connection (not a transaction pooler).
  const feed = await createReceptionFeed(pool, obs.unexpectedError('feed'));
  const app = createApp({
    pool, feed, obs,
    verifier: loadAuthVerifier(),
    appOrigin: config.appOrigin,
    passKey: loadPassKey(),
    catalog: catalogFromEnv(),
    publicConfig: { supabaseUrl: config.supabaseUrl, supabaseAnonKey: config.supabaseAnonKey },
    trustedProxyHops: config.trustedProxyHops,
  });
  const server = createServer((req, res) => void app.handler(req, res));
  const metrics = createServer(app.metricsHandler);
  server.listen(config.port, config.host);
  metrics.listen(config.metricsPort, config.metricsHost);
  process.stdout.write(`${JSON.stringify({ ts: new Date().toISOString(), level: 'info', event: 'server.started', port: config.port, metrics_port: config.metricsPort })}\n`);

  const stop = () => {
    server.close();
    metrics.close();
    server.closeAllConnections(); // SSE streams would otherwise hold the process open
    void feed.close().finally(() => pool.end());
  };
  process.once('SIGTERM', stop);
  process.once('SIGINT', stop);
}

if (import.meta.main) await main();
