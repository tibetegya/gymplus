// Browser smoke: the real PWA in headless Chrome against the real HTTP app
// (src/server/http.ts) on a per-file fixture database. Drives a member phone
// and a reception tablet as two isolated browser profiles over the Chrome
// DevTools Protocol (no test-only hooks in the app):
//   member: magic-link sign-in -> directory join -> themed home -> register
//           device -> workout logged online, then with the network gone, a
//           reload from the service worker cache, reconnect -> synced exactly once;
//   tablet: staff sign-in -> trusted device -> desk QR + live SSE feed;
//   check-in: the member opens the tablet's challenge URL -> granted, and the
//           tablet shows it.
// Needs Chrome/Chromium (CHROME_PATH, or google-chrome/chromium on PATH; CI's
// ubuntu image ships google-chrome). Skipped, loudly, when none is found,
// except under REQUIRE_BROWSER_SMOKE=1 (CI), where that is a failure.
import assert from 'node:assert/strict';
import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, describe, test } from 'node:test';
import type pg from 'pg';
import { ACCESS_RECEPTION_COPY } from '../../src/domain/access.ts';
import { createReceptionFeed, type ReceptionFeed } from '../../src/server/access/feed.ts';
import { createApp } from '../../src/server/http.ts';
import { createObservability } from '../../src/server/observability.ts';
import { createJwksVerifier } from '../../src/server/onboarding/auth.ts';
import { PASS_KEY } from '../helpers/access.ts';
import { U } from '../helpers/db.ts';
import { createUser, freshDatabase, ISSUER, mintJwt, SLUG_A, TEST_JWKS } from '../helpers/onboarding.ts';
import { staticCatalog } from '../helpers/workouts.ts';

function findChrome(): string | null {
  const candidates = [process.env.CHROME_PATH, 'google-chrome', 'google-chrome-stable', 'chromium', 'chromium-browser'].filter(Boolean) as string[];
  for (const c of candidates) if (spawnSync(c, ['--version'], { stdio: 'ignore' }).status === 0) return c;
  return null;
}
const CHROME = findChrome();
if (!CHROME && process.env.REQUIRE_BROWSER_SMOKE) throw new Error('REQUIRE_BROWSER_SMOKE is set but no Chrome/Chromium was found (set CHROME_PATH)');
if (!CHROME) console.warn('# pwa-smoke: no Chrome found (set CHROME_PATH); browser smoke SKIPPED');

// ---------------------------------------------------------------------------
// Minimal CDP client
// ---------------------------------------------------------------------------
class Cdp {
  #ws: WebSocket;
  #id = 0;
  #pending = new Map<number, { resolve: (v: unknown) => void; reject: (e: Error) => void }>();
  readonly exceptions: string[] = [];
  private constructor(ws: WebSocket) {
    this.#ws = ws;
    ws.addEventListener('message', (m) => {
      const msg = JSON.parse(String(m.data)) as { id?: number; result?: unknown; error?: { message: string }; method?: string; params?: { exceptionDetails?: { exception?: { description?: string }; text?: string } } };
      if (msg.id !== undefined) {
        const p = this.#pending.get(msg.id);
        this.#pending.delete(msg.id);
        if (msg.error) p?.reject(new Error(msg.error.message));
        else p?.resolve(msg.result);
      } else if (msg.method === 'Runtime.exceptionThrown') {
        const d = msg.params?.exceptionDetails;
        this.exceptions.push(d?.exception?.description ?? d?.text ?? 'exception');
      }
    });
  }
  static async connect(url: string): Promise<Cdp> {
    const ws = new WebSocket(url);
    await new Promise((resolve, reject) => {
      ws.addEventListener('open', resolve, { once: true });
      ws.addEventListener('error', reject, { once: true });
    });
    return new Cdp(ws);
  }
  send<T = Record<string, unknown>>(method: string, params: Record<string, unknown> = {}, sessionId?: string): Promise<T> {
    const id = ++this.#id;
    this.#ws.send(JSON.stringify({ id, method, params, sessionId }));
    return new Promise((resolve, reject) => this.#pending.set(id, { resolve: resolve as (v: unknown) => void, reject }));
  }
  close(): void {
    this.#ws.close();
  }
}

/** One isolated browser profile (its own storage, service worker and IndexedDB) = one phone. */
class Page {
  readonly cdp: Cdp;
  readonly session: string;
  constructor(cdp: Cdp, session: string) {
    this.cdp = cdp;
    this.session = session;
  }
  static async open(cdp: Cdp): Promise<Page> {
    const { browserContextId } = await cdp.send<{ browserContextId: string }>('Target.createBrowserContext');
    const { targetId } = await cdp.send<{ targetId: string }>('Target.createTarget', { url: 'about:blank', browserContextId });
    const { sessionId } = await cdp.send<{ sessionId: string }>('Target.attachToTarget', { targetId, flatten: true });
    const page = new Page(cdp, sessionId);
    await cdp.send('Runtime.enable', {}, sessionId);
    await cdp.send('Network.enable', {}, sessionId);
    return page;
  }
  async eval<T = unknown>(expression: string): Promise<T> {
    const r = await this.cdp.send<{ result: { value?: T }; exceptionDetails?: { text: string } }>(
      'Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true }, this.session);
    if (r.exceptionDetails) throw new Error(`eval failed: ${r.exceptionDetails.text}: ${expression}`);
    return r.result.value as T;
  }
  async goto(url: string): Promise<void> {
    await this.cdp.send('Page.navigate', { url }, this.session);
    await this.waitFor(`document.readyState === 'complete'`);
  }
  async waitFor(expression: string, timeoutMs = 15_000): Promise<void> {
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      try {
        if (await this.eval<boolean>(`!!(${expression})`)) return;
      } catch {
        // navigation in progress
      }
      if (Date.now() > deadline) {
        const text = await this.eval<string>('document.body?.innerText ?? ""').catch(() => '');
        throw new Error(`timed out waiting for ${expression}\n--- page text ---\n${text}`);
      }
      await new Promise((r) => setTimeout(r, 100));
    }
  }
  text(): Promise<string> {
    return this.eval<string>('document.body.innerText');
  }
  /** Clicks the first button whose text is exactly `label`. */
  async click(label: string): Promise<void> {
    await this.waitFor(`[...document.querySelectorAll('button')].some((b) => b.textContent === ${JSON.stringify(label)} && !b.disabled)`);
    await this.eval(`[...document.querySelectorAll('button')].find((b) => b.textContent === ${JSON.stringify(label)} && !b.disabled).click()`);
  }
  async fill(selector: string, value: string): Promise<void> {
    await this.waitFor(`document.querySelector(${JSON.stringify(selector)})`);
    await this.eval(`(() => { const el = document.querySelector(${JSON.stringify(selector)}); el.value = ${JSON.stringify(value)}; })()`);
  }
  offline(on: boolean): Promise<unknown> {
    return this.cdp.send('Network.emulateNetworkConditions', { offline: on, latency: 0, downloadThroughput: -1, uploadThroughput: -1 }, this.session);
  }
}

// ---------------------------------------------------------------------------

// File level: freshDatabase() registers the file's teardown hook.
const pool: pg.Pool | null = CHROME ? await freshDatabase() : null;

describe('PWA in a real browser', { skip: CHROME ? false : 'no Chrome/Chromium available' }, () => {
  const db = () => pool!;
  let feed: ReceptionFeed;
  let server: Server;
  let origin = '';
  let port = 0;
  let chrome: ChildProcess;
  let cdp: Cdp;
  let profileDir = '';

  const listen = () => new Promise<void>((resolve) => server.listen(port, '127.0.0.1', resolve));
  const goDown = () => new Promise<void>((resolve) => {
    server.close(() => resolve());
    server.closeAllConnections();
  });
  const storedEvents = async (userId: string) =>
    Number((await db().query('select count(*)::int as n from public.workout_events w join public.gym_memberships m on m.id = w.membership_id where m.user_id = $1', [userId])).rows[0].n);

  before(async () => {
    feed = await createReceptionFeed(db());
    const app = createApp({
      pool: db(), feed,
      verifier: createJwksVerifier({ issuer: ISSUER, fetchJwks: async () => TEST_JWKS }),
      appOrigin: 'http://127.0.0.1', // only the challenge fragment of QR URLs is used below
      passKey: PASS_KEY,
      catalog: staticCatalog(),
      obs: createObservability({ sink: () => undefined }),
      // Dev sign-in links stand in for the Neon Auth email code (no mailbox in CI).
      publicConfig: { authUrl: 'https://ep-test.neonauth.invalid/neondb/auth', devLinks: true },
    });
    server = createServer((req, res) => void app.handler(req, res));
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    port = (server.address() as AddressInfo).port;
    origin = `http://127.0.0.1:${port}`;

    profileDir = mkdtempSync(join(tmpdir(), 'gymplus-chrome-'));
    chrome = spawn(CHROME!, [
      '--headless=new', '--remote-debugging-port=0', `--user-data-dir=${profileDir}`,
      '--no-first-run', '--no-default-browser-check', '--no-sandbox', '--disable-gpu', 'about:blank',
    ], { stdio: ['ignore', 'ignore', 'pipe'] });
    const wsUrl = await new Promise<string>((resolve, reject) => {
      let buf = '';
      chrome.stderr!.on('data', (d: Buffer) => {
        buf += d.toString();
        const m = /DevTools listening on (ws:\/\/\S+)/.exec(buf);
        if (m) resolve(m[1]!);
      });
      chrome.once('exit', (code) => reject(new Error(`chrome exited ${code}: ${buf}`)));
    });
    cdp = await Cdp.connect(wsUrl);
  });

  after(async () => {
    cdp?.close();
    chrome?.kill('SIGKILL');
    server?.closeAllConnections();
    await new Promise((r) => server?.close(r));
    await feed?.close();
    if (profileDir) rmSync(profileDir, { recursive: true, force: true });
  });

  test('member and reception tablet run join -> device -> offline workout -> check-in end to end', { timeout: 120_000 }, async () => {
    const member = await createUser(db(), 'pwa');
    const phone = await Page.open(cdp);
    const tablet = await Page.open(cdp);

    // ---- member: magic-link sign-in, directory join, themed home -------------
    await phone.goto(`${origin}/#access_token=${mintJwt(member)}&expires_in=3600`);
    await phone.waitFor(`document.body.innerText.includes('Find your gym')`);
    assert.equal(await phone.eval('location.hash'), '', 'the session fragment is dropped from the URL');
    await phone.fill('input[type=search]', 'Kira');
    await phone.click('Search');
    await phone.click('Join');
    await phone.waitFor(`document.querySelector('header.gym h1')?.textContent === 'Kira Iron House'`);
    const { rows: [gymA] } = await db().query(`select theme_config->>'primary_color' as c from public.gyms where slug = $1`, [SLUG_A]);
    assert.equal(
      (await phone.eval<string>(`getComputedStyle(document.documentElement).getPropertyValue('--primary').trim()`)).toUpperCase(),
      String(gymA.c).toUpperCase(), 'gym A theme applied');

    // ---- device: first device of the membership becomes trusted --------------
    await phone.click('Device');
    await phone.click('Register this phone');
    await phone.waitFor(`document.body.innerText.includes('This phone is your trusted device.')`);

    // ---- workout online ---------------------------------------------------------
    await phone.click('Workout');
    await phone.click('Start workout');
    await phone.click('Log set');
    await phone.waitFor(`document.querySelectorAll('#outbox [data-state=synced]').length === 2`);
    assert.equal(await storedEvents(member), 2);
    // The service worker controls the page and holds the shell before we go offline.
    await phone.waitFor('navigator.serviceWorker.controller');

    // ---- network gone: log, reload from cache, still pending --------------------
    await phone.offline(true);
    await goDown();
    await phone.waitFor('navigator.onLine === false');
    await phone.click('Log set');
    await phone.waitFor(`document.querySelectorAll('#outbox [data-state=pending]').length === 1`);
    await phone.goto(`${origin}/`); // served by the service worker
    await phone.waitFor(`document.body.innerText.includes('Offline: showing what this phone saved.')`);
    await phone.click('Workout');
    await phone.waitFor(`document.querySelectorAll('#outbox [data-state=pending]').length === 1`);
    assert.equal(await storedEvents(member), 2, 'nothing reached the server while offline');

    // ---- reconnect: the `online` trigger flushes, exactly once ------------------
    await listen();
    await phone.offline(false);
    await phone.waitFor(`document.querySelectorAll('#outbox [data-state=synced]').length === 3`);
    assert.equal(await storedEvents(member), 3);
    assert.equal(await phone.eval('localStorage.length > 0 && Object.keys(localStorage).some((k) => k.startsWith("gymplus.device.v1."))'), true);

    // ---- give the member a plan (payments are out of scope) ------------------------
    await db().query(
      `insert into public.subscriptions (gym_id, membership_id, plan_code, status, starts_on, expires_on)
       select m.gym_id, m.id, 'monthly', 'active', current_date - 1, current_date + 29
         from public.gym_memberships m join public.gyms g on g.id = m.gym_id where m.user_id = $1 and g.slug = $2`,
      [member, SLUG_A]);

    // ---- tablet: staff sign-in, trusted device, live desk -------------------------
    await tablet.goto(`${origin}/reception#access_token=${mintJwt(U.staffA)}&expires_in=3600`);
    await tablet.click('Device');
    await tablet.click('Register this phone');
    await tablet.waitFor(`document.body.innerText.includes('This phone is your trusted device.')`);
    await tablet.click('Reception');
    await tablet.waitFor(`document.querySelector('img[data-qr=ready]') && document.body.innerText.includes('Live')`);

    // The member's camera would read the QR; issue the same kind of challenge with the tablet's own credentials.
    const tabletSecret = await tablet.eval<string>(`Object.entries(localStorage).find(([k]) => k.startsWith('gymplus.device.v1.'))[1]`);
    const issued = await fetch(`${origin}/api/reception/challenges`, {
      method: 'POST',
      headers: { authorization: `Bearer ${mintJwt(U.staffA)}`, 'x-gymplus-gym': SLUG_A, 'x-gymplus-device': tabletSecret, 'content-type': 'application/json' },
      body: JSON.stringify({ desk_ref: 'a5000000-0000-4000-8000-000000000001' }),
    });
    assert.equal(issued.status, 201);
    const { qr_url: qrUrl } = (await issued.json()) as { qr_url: string };
    const challenge = qrUrl.slice(qrUrl.indexOf('#'));

    // ---- check-in from the scanned URL -----------------------------------------------
    await phone.goto(`${origin}/check-in${challenge}`);
    await phone.waitFor(`document.querySelector('.result')`);
    assert.match(await phone.text(), /Checked in/);
    assert.equal(await phone.eval('location.hash'), '', 'the challenge fragment is dropped from the URL');
    await tablet.waitFor(`document.querySelector('#feed .event.granted')?.textContent.includes(${JSON.stringify(ACCESS_RECEPTION_COPY.granted)})`);

    assert.deepEqual(cdp.exceptions, [], 'no uncaught page errors');
  });
});
