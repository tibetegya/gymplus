// PWA shell units: the W3 flush triggers (M-OUTBOX-TRIGGERS), durable storage
// request, the Neon Auth session client, and the service worker precache.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { mock, test } from 'node:test';
import { IDBFactory } from 'fake-indexeddb';
import { MemoryOutboxStore, WorkoutOutbox, type SyncTransport } from '../../src/domain/workout-outbox.ts';
import type { EventResult } from '../../src/domain/workouts.ts';
import { AuthClient, contactKind, sessionFromFragment, tokenSubject } from '../../src/web/auth.ts';
import { openUserOutbox, outboxUserKey, startOutboxSync, type FlushTrigger } from '../../src/web/sync.ts';

const root = new URL('../..', import.meta.url).pathname;
const USER = '0f000000-0000-4000-8000-000000000001';
const jwt = (sub: string, exp?: number) => `h.${Buffer.from(JSON.stringify({ sub, exp })).toString('base64url')}.s`;

function acceptingTransport(): SyncTransport & { pushes: number } {
  const t = {
    pushes: 0,
    async push(_gym: string, events: { event_id: string }[]) {
      t.pushes += 1;
      return { ok: true as const, results: events.map((e) => ({ event_id: e.event_id, status: 'accepted', member_seq: 1 }) as EventResult) };
    },
  };
  return t;
}

test('flush triggers: app start or sign-in, every online event and the timer, and stop() removes them', async () => {
  mock.timers.enable({ apis: ['setInterval'] });
  try {
    const outbox = new WorkoutOutbox(new MemoryOutboxStore());
    const events = new EventTarget();
    const transport = acceptingTransport();
    const seen: FlushTrigger[] = [];
    const sync = startOutboxSync({ outbox, transport, events, initialTrigger: 'sign_in', intervalMs: 1000, isOnline: () => true, onFlushed: (_r, t) => seen.push(t) });
    await new Promise((r) => setImmediate(r));
    assert.deepEqual(seen, ['sign_in']);

    await outbox.record('kira-iron-house', crypto.randomUUID(), { type: 'session_started', data: {} });
    events.dispatchEvent(new Event('online'));
    await new Promise((r) => setImmediate(r));
    assert.deepEqual(seen, ['sign_in', 'online']);
    assert.equal((await outbox.entries())[0]!.state, 'synced');

    mock.timers.tick(1000);
    await new Promise((r) => setImmediate(r));
    assert.deepEqual(seen, ['sign_in', 'online', 'timer']);

    sync.stop();
    events.dispatchEvent(new Event('online'));
    mock.timers.tick(5000);
    await new Promise((r) => setImmediate(r));
    assert.equal(seen.length, 3, 'no flush after stop()');
  } finally {
    mock.timers.reset();
  }
});

test('known offline: no attempt is spent; back online: network-backoff entries are sent at once', async () => {
  let online = false;
  let fail = true;
  const outbox = new WorkoutOutbox(new MemoryOutboxStore(), { baseDelayMs: 60_000 });
  const ok = acceptingTransport();
  const transport: SyncTransport = { push: async (gym, events) => { if (fail) throw new TypeError('Failed to fetch'); return ok.push(gym, events); } };
  const events = new EventTarget();
  const sync = startOutboxSync({ outbox, transport, events, initialTrigger: 'start', isOnline: () => online });
  await outbox.record('kira-iron-house', crypto.randomUUID(), { type: 'session_started', data: {} });
  await sync.flush('timer');
  assert.equal((await outbox.entries())[0]!.attempts, 0, 'nothing attempted while offline');

  online = true; // flaky network: the browser says online, the request still fails -> backoff
  await sync.flush('timer');
  const backingOff = (await outbox.entries())[0]!;
  assert.equal(backingOff.last_error, 'network');
  assert.ok(backingOff.next_attempt_at! > Date.now() + 1000);

  fail = false;
  events.dispatchEvent(new Event('online'));
  await new Promise((r) => setTimeout(r, 10));
  assert.equal((await outbox.entries())[0]!.state, 'synced', 'the online trigger did not wait out the backoff');
  sync.stop();
});

test('a flush that throws never escapes into the page and loses nothing', async () => {
  const store = new MemoryOutboxStore();
  const outbox = new WorkoutOutbox(store);
  await outbox.record('kira-iron-house', crypto.randomUUID(), { type: 'session_started', data: {} });
  const broken: SyncTransport = { push: async () => { throw new TypeError('Failed to fetch'); } };
  const reports: unknown[] = [];
  const sync = startOutboxSync({ outbox, transport: broken, events: new EventTarget(), initialTrigger: 'start', isOnline: () => true, onFlushed: (r) => reports.push(r) });
  await sync.flush('manual'); // resolves, never rejects
  sync.stop();
  assert.equal((await outbox.entries()).length, 1);
  assert.notEqual((await outbox.entries())[0]!.state, 'synced');
});

test('the durable outbox is per user, in IndexedDB, and asks for persistent storage', async () => {
  const original = globalThis.indexedDB;
  globalThis.indexedDB = new IDBFactory();
  try {
    let asked = 0;
    const nav = { storage: { persist: async () => { asked += 1; return true; } } };
    const a = await openUserOutbox(USER, nav);
    assert.equal(a.persisted, true);
    assert.equal(asked, 1);
    await a.outbox.record('kira-iron-house', crypto.randomUUID(), { type: 'session_started', data: {} });
    const b = await openUserOutbox('0f000000-0000-4000-8000-000000000002', {});
    assert.equal((await b.outbox.entries()).length, 0, 'another account on the same phone sees nothing');
    const again = await openUserOutbox(USER, {});
    assert.equal((await again.outbox.entries()).length, 1, 'survives reopening');
    for (const s of [a.store, b.store, again.store]) s.close();
    assert.match(await outboxUserKey(USER), /^[A-Za-z0-9_-]{43}$/);
    assert.notEqual(await outboxUserKey(USER), USER, 'the raw user id is not the database name');
  } finally {
    globalThis.indexedDB = original;
  }
});

test('auth: dev sign-in fragment, contact kinds and unverified sub decoding', () => {
  const s = sessionFromFragment(`#access_token=${jwt(USER)}&expires_in=60`, 1000);
  assert.deepEqual(s, { accessToken: jwt(USER), expiresAt: 61_000, userId: USER });
  assert.equal(sessionFromFragment('#gpj_abc'), null);
  assert.equal(sessionFromFragment(`#access_token=${jwt('not-a-uuid')}`), null);
  assert.equal(tokenSubject('garbage'), null);
  assert.equal(contactKind('+256700000001'), 'phone');
  assert.equal(contactKind('a@b.co'), 'email');
  assert.equal(contactKind('0700000001'), null);
  assert.equal(new AuthClient({ authUrl: 'https://n' }, memoryStorage()).devLinks, false, 'production config never honours sign-in links');
});

function memoryStorage() {
  const m = new Map<string, string>();
  return { getItem: (k: string) => m.get(k) ?? null, setItem: (k: string, v: string) => void m.set(k, v), removeItem: (k: string) => void m.delete(k), m };
}

test('auth: email one-time code goes to Neon Auth with its own cookie (credentials: include), then /token; phone sign-in is refused', async () => {
  const calls: { url: string; method: string; body: unknown; credentials: RequestCredentials | undefined; headers: Headers }[] = [];
  const exp = 1_900_000;
  const token = jwt(USER, exp);
  const fetchStub = (async (url: string, init: RequestInit) => {
    calls.push({ url, method: init.method ?? 'GET', body: init.body ? JSON.parse(String(init.body)) : undefined, credentials: init.credentials, headers: new Headers(init.headers) });
    if (url.endsWith('/token')) return new Response(JSON.stringify({ token }), { status: 200 });
    return new Response('{}', { status: 200 });
  }) as typeof fetch;
  const store = memoryStorage();
  // A phone that still holds a Supabase-era session (access + refresh token).
  store.setItem('gymplus.session.v1', JSON.stringify({ accessToken: jwt(USER), refreshToken: 'supabase-refresh', expiresAt: 9e15, userId: USER }));
  const auth = new AuthClient({ authUrl: 'https://ep-x.neonauth.invalid/neondb/auth/' }, store, { fetch: fetchStub, now: () => 0 });
  assert.equal(auth.session, null, 'a Supabase-era session is never used');
  assert.equal(store.getItem('gymplus.session.v1'), null, 'and is deleted, refresh token included');
  await assert.rejects(auth.sendCode('+256700000001'), /phone is not available/);
  await auth.sendCode('a@b.co');
  await auth.verifyCode('a@b.co', ' 123456 ');
  const base = 'https://ep-x.neonauth.invalid/neondb/auth';
  assert.deepEqual(calls.map((c) => [c.method, c.url, c.body, c.credentials]), [
    ['POST', `${base}/email-otp/send-verification-otp`, { email: 'a@b.co', type: 'sign-in' }, 'include'],
    ['POST', `${base}/sign-in/email-otp`, { email: 'a@b.co', otp: '123456' }, 'include'],
    ['GET', `${base}/token`, undefined, 'include'],
  ]);
  assert.ok(calls.every((c) => !c.headers.has('authorization') && !c.headers.has('apikey')), 'no keys are sent to Neon Auth');
  assert.deepEqual(auth.session, { accessToken: token, expiresAt: exp * 1000, userId: USER });
  assert.equal(new AuthClient({ authUrl: 'x' }, store).session?.userId, USER, 'session restored after reload');
  await assert.rejects(auth.sendCode('0700'), /email address/);
  auth.signOut();
  assert.equal(auth.session, null);
  assert.deepEqual(calls.at(-1) && [calls.at(-1)!.method, calls.at(-1)!.url, calls.at(-1)!.credentials], ['POST', `${base}/sign-out`, 'include']);
});

test('auth: a rejected code never creates a session', async () => {
  const auth = new AuthClient({ authUrl: 'https://n' }, memoryStorage(), {
    fetch: (async () => new Response('{"code":"INVALID_OTP"}', { status: 400 })) as typeof fetch,
  });
  await assert.rejects(auth.verifyCode('a@b.co', '000000'), /not valid or has expired/);
  assert.equal(auth.session, null);
});

test('auth: refresh before expiry; a rejected refresh or a different account signs out; offline keeps the session', async () => {
  const OTHER = '0f000000-0000-4000-8000-000000000009';
  let now = 0;
  let answer: () => Response | Promise<Response> = () => new Response(JSON.stringify({ token: jwt(USER, 4000) }));
  const auth = new AuthClient({ authUrl: 'https://n' }, memoryStorage(), { fetch: (async () => answer()) as typeof fetch, now: () => now });
  auth.setSession({ accessToken: jwt(USER, 100), expiresAt: 100_000, userId: USER });
  assert.equal(await auth.getAccessToken(), jwt(USER, 100), 'fresh token used as is');
  now = 50_000;
  assert.equal(await auth.getAccessToken(), jwt(USER, 4000), 'refreshed within a minute of expiry');

  now = 4_000_000;
  answer = () => { throw new TypeError('offline'); };
  assert.equal(await auth.getAccessToken(), jwt(USER, 4000), 'offline: keep the session');

  answer = () => new Response('oops', { status: 503 });
  assert.equal(await auth.getAccessToken(), jwt(USER, 4000), 'Neon Auth outage: keep the session');

  answer = () => new Response(JSON.stringify({ token: jwt(OTHER, 9000) }));
  assert.equal(await auth.getAccessToken(), null, 'a refresh can never switch the account');
  assert.equal(auth.session, null);

  auth.setSession({ accessToken: jwt(USER, 0), expiresAt: 0, userId: USER });
  answer = () => new Response('{"code":"UNAUTHORIZED"}', { status: 401 });
  assert.equal(await auth.getAccessToken(), null, 'Neon Auth session gone: signed out');
  assert.equal(auth.session, null);
});

test('the service worker precaches the whole shell module graph and never caches the API', () => {
  // Parsed, not imported: the module registers worker event handlers on load.
  const sw = readFileSync(join(root, 'src/web/sw.ts'), 'utf8');
  const PRECACHE = [...(/PRECACHE = \[([^\]]+)\]/.exec(sw)?.[1] ?? '').matchAll(/'([^']+)'/g)].map((m) => m[1]!);
  const graph = new Set<string>();
  const visit = (rel: string) => {
    if (graph.has(rel)) return;
    graph.add(rel);
    const source = readFileSync(join(root, 'src', rel), 'utf8');
    for (const [, spec] of source.matchAll(/^import\s+(?!type\b)[^;]*?from\s+'(\.[^']+)'/gm)) {
      visit(join(rel, '..', spec!).replace(/\\/g, '/'));
    }
  };
  visit('web/app.ts');
  const needed = [...graph].map((p) => `/app/${p}`).sort();
  assert.deepEqual(needed.filter((p) => !PRECACHE.includes(p)), [], 'modules missing from PRECACHE');
  assert.deepEqual(PRECACHE.filter((p) => p.startsWith('/app/') && !needed.includes(p)), [], 'stale PRECACHE entries');
  assert.ok(PRECACHE.includes('/') && PRECACHE.includes('/vendor/qrcode.mjs'));
  assert.ok(!PRECACHE.some((p) => p.startsWith('/api/')));
  assert.match(sw, /startsWith\('\/api\/'\)\) return;/);
});

test('browser code builds DOM without HTML parsing', () => {
  for (const file of ['app.ts', 'auth.ts', 'sync.ts', 'sw.ts']) {
    assert.doesNotMatch(readFileSync(join(root, 'src/web', file), 'utf8'), /innerHTML|outerHTML|insertAdjacentHTML|document\.write|eval\(/, file);
  }
});
