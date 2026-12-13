// PWA service worker (client-safe): keeps the app shell available offline so a
// member can reopen the app in airplane mode and log a workout (W3, M-OFFLINE).
// Network first, cache as fallback: a deploy reaches phones on the next online
// load. The API is never cached here; workout data lives in the IndexedDB outbox.

// Every module of the shell's import graph (tests/unit/pwa-shell.test.ts keeps this complete).
// A classic worker script: no import/export.
const PRECACHE = [
  '/', '/app.css', '/manifest.webmanifest', '/config.json', '/vendor/qrcode.mjs',
  '/app/web/app.ts', '/app/web/auth.ts', '/app/web/reception-stream.ts', '/app/web/sync.ts',
  '/app/domain/access.ts', '/app/domain/exercise-catalog.ts', '/app/domain/idb-outbox-store.ts',
  '/app/domain/onboarding.ts', '/app/domain/workout-outbox.ts', '/app/domain/workouts.ts',
];

const CACHE = 'gymplus-shell-v2';
const SHELL_ROUTES = ['/join', '/check-in', '/reception', '/about'];

interface SwExtendableEvent extends Event { waitUntil(p: Promise<unknown>): void }
interface SwFetchEvent extends SwExtendableEvent { request: Request; respondWith(r: Promise<Response>): void }
interface SwGlobal {
  addEventListener(type: 'install' | 'activate', fn: (e: SwExtendableEvent) => void): void;
  addEventListener(type: 'fetch', fn: (e: SwFetchEvent) => void): void;
  skipWaiting(): Promise<void>;
  clients: { claim(): Promise<void> };
  location: Location;
}
const sw = globalThis as unknown as SwGlobal;

sw.addEventListener('install', (e) => {
  e.waitUntil(caches.open(CACHE).then((c) => c.addAll(PRECACHE)).then(() => sw.skipWaiting()));
});

sw.addEventListener('activate', (e) => {
  e.waitUntil(caches.keys()
    .then((keys) => Promise.all(keys.filter((k) => k !== CACHE).map((k) => caches.delete(k))))
    .then(() => sw.clients.claim()));
});

sw.addEventListener('fetch', (e) => {
  const url = new URL(e.request.url);
  if (e.request.method !== 'GET' || url.origin !== sw.location.origin || url.pathname.startsWith('/api/')) return;
  const key = SHELL_ROUTES.includes(url.pathname) ? '/' : url.pathname;
  e.respondWith(fetch(e.request).then(async (res) => {
    if (res.ok) await (await caches.open(CACHE)).put(key, res.clone());
    return res;
  }).catch(async () => (await caches.match(key)) ?? Response.error()));
});
