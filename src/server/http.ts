// SERVER-ONLY. The Phase 1 HTTP entrypoint composition: every integrated API
// (W2 onboarding, W3 workouts, W4 access) behind the W5 instrumentation, the
// W4 reception SSE stream, and the member/reception PWA shell. main.ts reads
// the environment and listens; tests build the same app with fixture deps.
//
// Boundaries kept here:
//   * only src/web and src/domain (client-safe by lint rule) are ever served to
//     a browser, as type-stripped ES modules; src/server is unreachable;
//   * /config.json carries public values only (the Neon Auth URL);
//   * /metrics is NOT on this handler: it is served by metricsHandler, which
//     main.ts binds to loopback only (OPERATIONS §5, M-OBS-WIRING);
//   * the client address comes from the trusted proxy depth, never from a
//     header the client controls (OPERATIONS §2, M-CLIENT-ADDRESS).
import { readFileSync } from 'node:fs';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { stripTypeScriptTypes } from 'node:module';
import type { Pool } from 'pg';
import { createAccessApi, mountApis, RECEPTION_STREAM_ROUTE } from './access/api.ts';
import type { ReceptionFeed } from './access/feed.ts';
import type { SecretValue } from './env.ts';
import { createObservability, instrumentApi, instrumentStream, type Observability } from './observability.ts';
import { createOnboardingApi, type ApiRequest } from './onboarding/api.ts';
import type { AuthVerifier } from './onboarding/auth.ts';
import { toNodeHandler } from './onboarding/node-http.ts';
import type { RateLimits } from './onboarding/rate-limit.ts';
import type { AccessLimits } from './access/rate-limit.ts';
import { createWorkoutApi, WORKOUT_MAX_BODY_BYTES } from './workouts/api.ts';
import type { ExerciseCatalogProvider } from './workouts/opengym-adapter.ts';

export interface PublicConfig {
  /** NEON_AUTH_BASE_URL: the browser signs in against it directly (credentialed CORS, trusted domains). */
  authUrl: string;
  /** `npm run dev` only: accept `#access_token=` sign-in links. Never set by main.ts. */
  devLinks?: boolean;
}

export interface AppDeps {
  pool: Pool;
  verifier: AuthVerifier;
  /** Public PWA origin (QR join and check-in URLs). */
  appOrigin: string;
  passKey: SecretValue;
  catalog: ExerciseCatalogProvider;
  feed: ReceptionFeed;
  publicConfig: PublicConfig;
  /** Number of trusted proxies in front of the app; 0 = use the socket peer. */
  trustedProxyHops?: number;
  obs?: Observability;
  limits?: Partial<RateLimits>;
  accessLimits?: Partial<AccessLimits>;
}

/**
 * Client address behind `hops` trusted proxies: the entry the outermost trusted
 * proxy appended to X-Forwarded-For. Anything further left is client-supplied
 * and ignored. Too few entries -> undefined -> the API fails closed.
 */
export function clientAddressFor(hops: number): (req: ApiRequest) => string | undefined {
  if (!Number.isInteger(hops) || hops < 0) throw new Error('trustedProxyHops must be a non-negative integer');
  if (hops === 0) return (req) => req.remoteAddress;
  return (req) => {
    const list = (req.headers['x-forwarded-for'] ?? '').split(',').map((s) => s.trim()).filter(Boolean);
    return list.length >= hops ? list[list.length - hops] : undefined;
  };
}

const SRC = new URL('../', import.meta.url);
const QR_MODULE = new URL('../../node_modules/qrcode-generator/dist/qrcode.mjs', import.meta.url);
/** Client-safe modules only: lint forbids src/web and src/domain from importing src/server or reading env. */
const MODULE_PATH = /^\/app\/((?:web|domain)\/[a-z0-9/-]+\.ts)$/;
/** Shell routes handled by the PWA's own router. */
const SHELL_ROUTES = new Set(['/', '/join', '/check-in', '/reception', '/about']);

const JS = 'text/javascript; charset=utf-8';

export function createApp(deps: AppDeps) {
  const obs = deps.obs ?? createObservability();
  const clientAddress = clientAddressFor(deps.trustedProxyHops ?? 0);
  const access = createAccessApi({
    pool: deps.pool, verifier: deps.verifier, appOrigin: deps.appOrigin, passKey: deps.passKey,
    clientAddress, limits: deps.accessLimits, onUnexpectedError: obs.unexpectedError('access'),
  });
  const api = instrumentApi(
    mountApis(
      createOnboardingApi({
        pool: deps.pool, verifier: deps.verifier, appOrigin: deps.appOrigin,
        clientAddress, limits: deps.limits, onUnexpectedError: obs.unexpectedError('onboarding'),
      }),
      createWorkoutApi({ pool: deps.pool, verifier: deps.verifier, catalog: deps.catalog, limits: deps.limits, onUnexpectedError: obs.unexpectedError('workouts') }),
      access,
    ),
    obs,
    { surface: 'api' },
  );
  const apiHandler = toNodeHandler(api, { maxBodyBytes: WORKOUT_MAX_BODY_BYTES });
  const streamHandler = instrumentStream(access.streamHandler(deps.feed), obs, { route: RECEPTION_STREAM_ROUTE });

  const authOrigin = new URL(deps.publicConfig.authUrl).origin;
  const securityHeaders = {
    'content-security-policy': [
      "default-src 'self'", "script-src 'self'", "style-src 'self'", `connect-src 'self' ${authOrigin}`,
      // https: covers approved exercise media and gym logos (both validated server-side).
      "img-src 'self' data: https:", "worker-src 'self'", "manifest-src 'self'",
      "base-uri 'none'", "form-action 'self'", "frame-ancestors 'none'", "object-src 'none'",
    ].join('; '),
    'x-content-type-options': 'nosniff',
    'referrer-policy': 'no-referrer',
    'x-frame-options': 'DENY',
  };

  // Files never change while the process runs; strip once.
  const cache = new Map<string, string>();
  const load = (key: string, build: () => string): string => {
    let value = cache.get(key);
    if (value === undefined) cache.set(key, (value = build()));
    return value;
  };
  const strip = (rel: string) => stripTypeScriptTypes(readFileSync(new URL(rel, SRC), 'utf8'), { mode: 'strip' });

  function staticAsset(path: string): { type: string; body: string; cache?: string } | null {
    if (SHELL_ROUTES.has(path)) return { type: 'text/html; charset=utf-8', body: load('index', () => readFileSync(new URL('web/index.html', SRC), 'utf8')) };
    const module = MODULE_PATH.exec(path)?.[1];
    if (module) {
      try {
        return { type: JS, body: load(module, () => strip(module)) };
      } catch {
        return null; // missing file
      }
    }
    switch (path) {
      // Served from the root so its scope covers the whole app.
      case '/sw.js': return { type: JS, body: load('sw', () => strip('web/sw.ts')) };
      case '/app.css': return { type: 'text/css; charset=utf-8', body: load('css', () => readFileSync(new URL('web/app.css', SRC), 'utf8')) };
      case '/manifest.webmanifest': return { type: 'application/manifest+json', body: load('manifest', () => readFileSync(new URL('web/manifest.webmanifest', SRC), 'utf8')) };
      case '/vendor/qrcode.mjs': return { type: JS, body: load('qr', () => readFileSync(QR_MODULE, 'utf8')) };
      case '/config.json': return { type: 'application/json; charset=utf-8', body: JSON.stringify(deps.publicConfig), cache: 'no-store' };
      default: return null;
    }
  }

  async function handler(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const path = new URL(req.url ?? '/', 'http://localhost').pathname;
    if (path.startsWith('/api/')) {
      if (path === RECEPTION_STREAM_ROUTE.split(' ')[1]) return streamHandler(req, res);
      return apiHandler(req, res);
    }
    const asset = req.method === 'GET' || req.method === 'HEAD' ? staticAsset(path) : null;
    if (!asset) {
      res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8', ...securityHeaders });
      res.end('Not found');
      return;
    }
    // no-cache: always revalidate, so a deploy reaches phones; the service worker serves the cached copy offline.
    res.writeHead(200, { 'content-type': asset.type, 'cache-control': asset.cache ?? 'no-cache', ...securityHeaders });
    res.end(req.method === 'HEAD' ? undefined : asset.body);
  }

  /** Internal-only: bind to loopback / the private network, never the public listener. */
  function metricsHandler(req: IncomingMessage, res: ServerResponse): void {
    const path = new URL(req.url ?? '/', 'http://localhost').pathname;
    if (req.method === 'GET' && path === '/metrics') {
      res.writeHead(200, { 'content-type': 'text/plain; version=0.0.4; charset=utf-8' });
      res.end(obs.renderPrometheus());
      return;
    }
    if (req.method === 'GET' && path === '/healthz') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end('{"ok":true}');
      return;
    }
    res.writeHead(404).end();
  }

  return { handler, metricsHandler, obs };
}
