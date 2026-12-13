// Gymplus Phase 1 PWA shell (client-safe). A thin client over the merged
// W2-W4 APIs: it renders what the server decides and never makes a security
// decision itself. Tenant = the x-gymplus-gym selector among the caller's own
// memberships; identity = the Supabase access token; device = the per-user
// device secret kept on this phone (ADR 0002 §6).
//
// DOM is built with createElement/textContent only: server data is never
// parsed as HTML.
import { AuthClient, sessionFromFragment, type Session } from './auth.ts';
import { openUserOutbox, outboxUserKey, startOutboxSync, type OutboxSync } from './sync.ts';
import { createFetchTransport, entryView, type OutboxEntry, type WorkoutOutbox } from '../domain/workout-outbox.ts';
import { DEVICE_DENIAL_COPY, JOIN_TOKEN_PATTERN, normalizePairingCode, type DeviceTrustState, type GymTheme } from '../domain/onboarding.ts';
import { ACCESS_MEMBER_COPY, ACCESS_RECEPTION_COPY, parseScannedChallenge, type CheckInResult, type LivePass, type ReceptionEvent } from '../domain/access.ts';
import { OPENGYM_ATTRIBUTION, OPENGYM_FORK, OPENGYM_PIN, type CatalogResponse, type CatalogExercise } from '../domain/exercise-catalog.ts';
import type { GymRole } from '../domain/states.ts';

// ---------------------------------------------------------------------------
// Types mirrored from the server responses (src/server is not importable here)
// ---------------------------------------------------------------------------
interface GymSummary { slug: string; name: string; role: GymRole; theme: GymTheme }
interface GymHome {
  gym: { slug: string; name: string; neighborhood: string | null; city: string; theme: GymTheme; houseRules: string[] };
  role: GymRole;
  subscription: { status: string; planCode: string | null; expiresOn: string | null; grantsAccess: boolean };
  device: DeviceTrustState;
  onboarding: { landing: string; steps: { key: string; done: boolean }[]; complete: boolean };
}
interface ApiResult<T> { status: number; body: T & { error?: string; request_id?: string; retry_after_seconds?: number } }

const STAFF: readonly GymRole[] = ['owner', 'admin', 'staff'];
const JOIN_KEY = 'gymplus.pending-join';
const CHALLENGE_KEY = 'gymplus.pending-challenge';

// ---------------------------------------------------------------------------
// Tiny DOM helper
// ---------------------------------------------------------------------------
type Child = Node | string | number | null | undefined | false;
function h<K extends keyof HTMLElementTagNameMap>(tag: K, props: Record<string, unknown> = {}, ...children: Child[]): HTMLElementTagNameMap[K] {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(props)) {
    if (v === undefined || v === null || v === false) continue;
    if (k.startsWith('on') && typeof v === 'function') el.addEventListener(k.slice(2), v as EventListener);
    else if (k === 'class') el.className = String(v);
    else el.setAttribute(k, v === true ? '' : String(v));
  }
  for (const c of children) if (c !== null && c !== undefined && c !== false) el.append(typeof c === 'number' ? String(c) : c);
  return el;
}
const $ = (id: string) => document.getElementById(id)!;
const safeHref = (url: string | null | undefined): string | null => (url && /^https:\/\//.test(url) ? url : null);

// ---------------------------------------------------------------------------
// App state
// ---------------------------------------------------------------------------
let auth: AuthClient;
let userKey = '';
let outbox: WorkoutOutbox | null = null;
let sync: OutboxSync | null = null;
let syncUser = '';
let gyms: GymSummary[] = [];
let home: GymHome | null = null;
let offline = false;
let tab = 'pass';
let cleanups: (() => void)[] = [];

const local = {
  get: (k: string): string | null => {
    try { return localStorage.getItem(`${k}.${userKey}`); } catch { return null; }
  },
  set: (k: string, v: string | null) => {
    try { if (v === null) localStorage.removeItem(`${k}.${userKey}`); else localStorage.setItem(`${k}.${userKey}`, v); } catch { /* private mode */ }
  },
};

function randomToken(bytes: number): string {
  const b = crypto.getRandomValues(new Uint8Array(bytes));
  let bin = '';
  for (const x of b) bin += String.fromCharCode(x);
  return btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

/** This phone's device secret for the signed-in user (≥256 bits, created once, never leaves except as the device header). */
function deviceSecret(create = false): string | null {
  let secret = local.get('gymplus.device.v1');
  if (!secret && create) {
    secret = randomToken(32);
    local.set('gymplus.device.v1', secret);
  }
  return secret;
}

async function api<T = Record<string, unknown>>(path: string, o: { method?: string; body?: unknown; gym?: string | null; device?: boolean; anon?: boolean; headers?: Record<string, string> } = {}): Promise<ApiResult<T>> {
  const headers: Record<string, string> = { ...o.headers };
  if (!o.anon) {
    const token = await auth.getAccessToken();
    if (token) headers.authorization = `Bearer ${token}`;
  }
  if (o.gym) headers['x-gymplus-gym'] = o.gym;
  const secret = o.device ? deviceSecret() : null;
  if (secret) headers['x-gymplus-device'] = secret;
  if (o.body !== undefined) headers['content-type'] = 'application/json';
  const res = await fetch(path, { method: o.method ?? 'GET', headers, body: o.body === undefined ? undefined : JSON.stringify(o.body) });
  const body = (res.status === 304 ? {} : await res.json().catch(() => ({}))) as ApiResult<T>['body'];
  if (res.status === 401 && !o.anon) {
    auth.signOut();
    void route('start');
  }
  return { status: res.status, body };
}

function errorText(r: ApiResult<unknown>): string {
  const code = r.body.error ?? `http_${r.status}`;
  const known: Record<string, string> = {
    rate_limited: `Too many attempts. Try again in ${r.body.retry_after_seconds ?? 60} seconds.`,
    gym_not_listed: 'That gym is not in the directory.',
    qr_only: 'This gym only accepts joins from the QR code at reception.',
    invalid_join_token: 'This join code is no longer valid. Ask reception for the current QR code.',
    forbidden_role: 'Your role at this gym cannot do this.',
    membership_inactive: 'Your membership at this gym is not active. Please see reception.',
    invalid_pairing_code: 'That pairing code is wrong or has expired.',
    catalog_unavailable: 'The exercise list is unavailable right now.',
  };
  return known[code] ?? `Something went wrong (${code}${r.body.request_id ? `, ref ${r.body.request_id}` : ''}).`;
}

// ---------------------------------------------------------------------------
// Rendering frame
// ---------------------------------------------------------------------------
function render(...content: Child[]): void {
  for (const fn of cleanups) fn();
  cleanups = [];
  const main = $('app');
  main.replaceChildren(...content.filter((c): c is Node | string => c !== null && c !== undefined && c !== false).map((c) => (typeof c === 'number' ? String(c) : c)));
}

function notice(text: string, kind: 'info' | 'error' | 'ok' = 'info'): HTMLElement {
  return h('p', { class: `notice ${kind}`, role: kind === 'error' ? 'alert' : 'status' }, text);
}

function applyTheme(theme: GymTheme | null): void {
  const root = document.documentElement.style;
  root.setProperty('--primary', theme?.primaryColor ?? '#111827');
  root.setProperty('--accent', theme?.accentColor ?? '#6B7280');
}

async function guarded(button: HTMLButtonElement | null, fn: () => Promise<void>): Promise<void> {
  if (button) button.disabled = true;
  try {
    await fn();
  } catch {
    $('flash').replaceChildren(notice('You appear to be offline. Try again when connected.', 'error'));
  } finally {
    if (button) button.disabled = false;
  }
}
const btn = (label: string, onclick: (b: HTMLButtonElement) => Promise<void> | void, cls = '') => {
  const b: HTMLButtonElement = h('button', { type: 'button', class: cls }, label);
  b.addEventListener('click', () => void guarded(b, async () => { await onclick(b); }));
  return b;
};

// ---------------------------------------------------------------------------
// Sign-in (Supabase one-time code) and join
// ---------------------------------------------------------------------------
function signInForm(intro: string): HTMLElement {
  const contact = h('input', { type: 'text', inputmode: 'email', autocomplete: 'username', placeholder: '+256700000000 or you@example.com', 'aria-label': 'Phone or email' });
  const code = h('input', { type: 'text', inputmode: 'numeric', autocomplete: 'one-time-code', placeholder: '6-digit code', 'aria-label': 'Code', hidden: true });
  const msg = h('div');
  const verify = btn('Sign in', async () => {
    try {
      await auth.verifyCode(contact.value.trim(), code.value);
      await route('sign_in');
    } catch (e) {
      msg.replaceChildren(notice((e as Error).message, 'error'));
    }
  });
  verify.hidden = true;
  const send = btn('Send code', async () => {
    try {
      await auth.sendCode(contact.value.trim());
      code.hidden = false;
      verify.hidden = false;
      msg.replaceChildren(notice('We sent you a code. Enter it below.', 'ok'));
      code.focus();
    } catch (e) {
      msg.replaceChildren(notice((e as Error).message, 'error'));
    }
  });
  return h('section', { class: 'card' }, h('h2', {}, 'Sign in'), h('p', {}, intro), contact, send, code, verify, msg);
}

async function renderJoin(token: string): Promise<void> {
  applyTheme(null);
  const preview = await api<{ gym: { name: string; neighborhood: string | null; theme: GymTheme } }>('/api/join/preview', { method: 'POST', body: { token }, anon: true });
  if (preview.status !== 200) {
    sessionStorage.removeItem(JOIN_KEY);
    render(h('section', { class: 'card' }, h('h2', {}, 'Join a gym'), notice(errorText(preview), 'error'), btn('Continue', () => route('start'))));
    return;
  }
  const gym = preview.body.gym;
  applyTheme(gym.theme);
  const header = h('section', { class: 'card brand' }, h('h2', {}, `Join ${gym.name}`), gym.neighborhood ? h('p', {}, gym.neighborhood) : null);
  if (!auth.session) {
    render(header, signInForm(`Sign in to join ${gym.name}.`));
    return;
  }
  render(header, h('section', { class: 'card' }, btn(`Join ${gym.name}`, async () => {
    const res = await api<{ selector: string }>('/api/join', { method: 'POST', body: { via: 'qr', token } });
    sessionStorage.removeItem(JOIN_KEY);
    if (res.status === 200 || res.status === 201) {
      local.set('gymplus.gym.v1', res.body.selector);
      await route('start');
    } else {
      $('flash').replaceChildren(notice(errorText(res), 'error'));
    }
  }, 'primary')));
}

function renderDirectory(): void {
  applyTheme(null);
  const q = h('input', { type: 'search', placeholder: 'Gym name or area', 'aria-label': 'Search gyms' });
  const results = h('ul', { class: 'list' });
  const search = btn('Search', async () => {
    const res = await api<{ gyms: { slug: string; name: string; neighborhood: string | null; directory_join_enabled?: boolean }[] }>(`/api/directory?q=${encodeURIComponent(q.value.trim())}`, { anon: true });
    if (res.status !== 200) {
      results.replaceChildren(h('li', {}, errorText(res)));
      return;
    }
    results.replaceChildren(...res.body.gyms.map((g) => h('li', {}, h('strong', {}, g.name), g.neighborhood ? ` · ${g.neighborhood}` : '', btn('Join', async () => {
      const joined = await api<{ selector: string }>('/api/join', { method: 'POST', body: { via: 'directory', gym: g.slug } });
      if (joined.status === 200 || joined.status === 201) {
        local.set('gymplus.gym.v1', joined.body.selector);
        await route('start');
      } else {
        $('flash').replaceChildren(notice(errorText(joined), 'error'));
      }
    }))));
    if (res.body.gyms.length === 0) results.replaceChildren(h('li', {}, 'No gyms found.'));
  });
  render(h('section', { class: 'card' }, h('h2', {}, 'Find your gym'),
    h('p', {}, 'Scan the QR code at your gym’s reception, or search the directory.'), q, search, results), signOutRow());
}

function renderGymPicker(): void {
  applyTheme(null);
  render(h('section', { class: 'card' }, h('h2', {}, 'Choose a gym'),
    h('ul', { class: 'list' }, ...gyms.map((g) => h('li', {}, btn(`${g.name} (${g.role})`, async () => {
      local.set('gymplus.gym.v1', g.slug);
      await route('start');
    }))))), signOutRow());
}

function signOutRow(): HTMLElement {
  return h('p', { class: 'row' }, btn('Sign out', async () => {
    sync?.stop();
    sync = null;
    outbox = null;
    syncUser = '';
    auth.signOut();
    await route('start');
  }, 'link'));
}

// ---------------------------------------------------------------------------
// Router
// ---------------------------------------------------------------------------
async function ensureOutbox(session: Session, trigger: 'start' | 'sign_in'): Promise<void> {
  if (syncUser === session.userId) return;
  sync?.stop();
  ({ outbox } = await openUserOutbox(session.userId));
  syncUser = session.userId;
  sync = startOutboxSync({
    outbox,
    transport: createFetchTransport({ baseUrl: location.origin, getAccessToken: () => auth.getAccessToken() }),
    events: window,
    initialTrigger: trigger,
    onFlushed: () => {
      if (tab === 'workout' && $('outbox')) void drawOutbox();
    },
  });
}

async function loadHome(): Promise<'ok' | 'none' | 'pick'> {
  try {
    const list = await api<{ gyms: GymSummary[] }>('/api/me/gyms');
    if (list.status !== 200) return 'none';
    gyms = list.body.gyms;
    if (gyms.length === 0) return 'none';
    let slug = local.get('gymplus.gym.v1');
    if (!gyms.some((g) => g.slug === slug)) slug = gyms.length === 1 ? gyms[0]!.slug : null;
    if (!slug) return 'pick';
    local.set('gymplus.gym.v1', slug);
    const res = await api<GymHome>('/api/me/gym', { gym: slug, device: true });
    if (res.status !== 200) return 'none';
    home = res.body;
    offline = false;
    local.set('gymplus.home.v1', JSON.stringify({ gyms, home }));
    return 'ok';
  } catch {
    // Offline: the last home seen on this phone keeps the workout log usable.
    const cached = JSON.parse(local.get('gymplus.home.v1') ?? 'null') as { gyms: GymSummary[]; home: GymHome } | null;
    if (!cached) throw new Error('offline');
    ({ gyms, home } = cached);
    offline = true;
    return 'ok';
  }
}

async function route(trigger: 'start' | 'sign_in' = 'start'): Promise<void> {
  $('flash').replaceChildren();
  const session = auth.session;
  userKey = session ? await outboxUserKey(session.userId) : '';
  if (location.pathname === '/about') return renderAbout();
  const pendingJoin = sessionStorage.getItem(JOIN_KEY);
  if (!session) {
    if (pendingJoin) return guarded(null, () => renderJoin(pendingJoin));
    applyTheme(null);
    const challenge = sessionStorage.getItem(CHALLENGE_KEY);
    render(signInForm(challenge ? 'Sign in to check in.' : 'Sign in with your phone number or email.'));
    return;
  }
  await ensureOutbox(session, trigger);
  if (pendingJoin) return guarded(null, () => renderJoin(pendingJoin));
  let state: Awaited<ReturnType<typeof loadHome>>;
  try {
    state = await loadHome();
  } catch {
    render(notice('You are offline and this phone has no saved gym yet. Connect once, then the app works offline.', 'error'));
    return;
  }
  if (state === 'none') return renderDirectory();
  if (state === 'pick') return renderGymPicker();
  applyTheme(home!.gym.theme);
  if (sessionStorage.getItem(CHALLENGE_KEY) || location.pathname === '/check-in') tab = 'check-in';
  else if (location.pathname === '/reception' && STAFF.includes(home!.role)) tab = 'reception';
  renderHome();
}

// ---------------------------------------------------------------------------
// Gym home
// ---------------------------------------------------------------------------
function renderHome(): void {
  const g = home!;
  const tabs: [string, string][] = [['pass', 'Pass'], ['check-in', 'Check in'], ['workout', 'Workout'], ['device', 'Device']];
  if (STAFF.includes(g.role)) tabs.push(['reception', 'Reception'], ['staff-devices', 'Pending devices']);
  if (g.role === 'owner' || g.role === 'admin') tabs.push(['join-qr', 'Join QR']);
  const nav = h('nav', { class: 'tabs', 'aria-label': 'Sections' }, ...tabs.map(([key, label]) => {
    const b = h('button', { type: 'button', 'aria-current': key === tab ? 'page' : null }, label);
    b.addEventListener('click', () => {
      tab = key;
      renderHome();
    });
    return b;
  }));
  const logo = safeHref(g.gym.theme.logoUrl);
  const header = h('header', { class: 'gym brand' },
    logo ? h('img', { src: logo, alt: '', class: 'logo' }) : null,
    h('div', {}, h('h1', {}, g.gym.name), h('p', {}, [g.gym.neighborhood, g.gym.city].filter(Boolean).join(', '))),
    gyms.length > 1 ? btn('Switch gym', () => { local.set('gymplus.gym.v1', null); renderGymPicker(); }, 'link') : null);
  const view = h('div', { id: 'view' });
  render(header, offline ? notice('Offline: showing what this phone saved. Workouts you log are kept here and sync later.') : null, nav, view, signOutRow());
  void guarded(null, () => drawTab(view));
}

async function drawTab(view: HTMLElement): Promise<void> {
  switch (tab) {
    case 'pass': return drawPass(view);
    case 'check-in': return drawCheckIn(view);
    case 'workout': return drawWorkout(view);
    case 'device': return drawDevice(view);
    case 'reception': return drawReception(view);
    case 'staff-devices': return drawStaffDevices(view);
    case 'join-qr': return drawJoinQr(view);
  }
}

function onboardingSteps(): HTMLElement {
  const names: Record<string, string> = { profile: 'Profile name', device: 'Trusted device', subscription: 'Active plan', join_qr: 'Gym join QR' };
  return h('ul', { class: 'steps' }, ...home!.onboarding.steps.map((s) => h('li', { class: s.done ? 'done' : 'todo' }, `${s.done ? '✓' : '•'} ${names[s.key] ?? s.key}`)));
}

// ---- live pass (display only, never an entry credential) --------------------
async function drawPass(view: HTMLElement): Promise<void> {
  const g = home!;
  const sub = g.subscription;
  view.replaceChildren(
    h('section', { class: 'card' }, h('h2', {}, 'Your gym'), onboardingSteps(),
      h('p', {}, sub.grantsAccess ? `Plan active${sub.expiresOn ? ` until ${sub.expiresOn}` : ''}.` : 'No active plan. Choose or renew a plan at reception.'),
      g.gym.houseRules.length ? h('details', {}, h('summary', {}, 'House rules'), h('ul', {}, ...g.gym.houseRules.map((r) => h('li', {}, r)))) : null),
    h('section', { class: 'card', id: 'pass' }, h('p', {}, 'Loading pass…')),
  );
  const draw = async () => {
    let res: ApiResult<{ pass: LivePass; refresh_after_seconds: number }>;
    try {
      res = await api('/api/me/pass', { gym: g.gym.slug, device: true });
    } catch {
      $('pass')?.replaceChildren(notice('The live pass needs a connection.'));
      return;
    }
    if (res.status !== 200) {
      $('pass')?.replaceChildren(notice(errorText(res), 'error'));
      return;
    }
    const p = res.body.pass;
    const action = p.status === 'ready' ? null : PASS_ACTION_COPY[p.nextAction] ?? 'Please see reception.';
    $('pass')?.replaceChildren(
      h('h2', {}, 'Live pass'),
      h('p', { class: `pass-code ${p.status}`, 'aria-live': 'polite' }, p.code),
      h('p', {}, p.memberDisplayName ?? ''),
      action ? notice(action, 'error') : notice('Ready. Scan the code on the reception screen to check in.', 'ok'),
      h('p', { class: 'fine' }, 'This pass changes every few seconds. It is not an entry ticket: reception checks you in only from the code you scan.'),
    );
    const t = setTimeout(() => void draw(), Math.max(1, res.body.refresh_after_seconds) * 1000);
    cleanups.push(() => clearTimeout(t));
  };
  await draw();
}

const PASS_ACTION_COPY: Partial<Record<LivePass['nextAction'], string>> = {
  register_device: DEVICE_DENIAL_COPY.device_not_registered,
  approve_device: DEVICE_DENIAL_COPY.device_pending_approval,
  renew_at_reception: ACCESS_MEMBER_COPY.entitlement_expired,
  see_reception: ACCESS_MEMBER_COPY.membership_inactive,
};

// ---- check-in (scan the tablet QR with the phone camera) ---------------------
async function drawCheckIn(view: HTMLElement): Promise<void> {
  const challenge = sessionStorage.getItem(CHALLENGE_KEY);
  if (!challenge) {
    view.replaceChildren(h('section', { class: 'card' }, h('h2', {}, 'Check in'),
      h('p', {}, 'Open your phone camera and scan the code on the reception screen. It opens this app and checks you in.')));
    return;
  }
  // Same key for every retry of this scan, so a lost response can never check in twice.
  const keyName = `gymplus.checkin-key.${challenge.slice(-12)}`;
  const idempotencyKey = sessionStorage.getItem(keyName) ?? randomToken(16);
  sessionStorage.setItem(keyName, idempotencyKey);
  view.replaceChildren(h('section', { class: 'card' }, h('p', {}, 'Checking you in…')));
  let res: ApiResult<CheckInResult>;
  try {
    res = await api<CheckInResult>('/api/access/check-in', { method: 'POST', device: true, body: { challenge, idempotency_key: idempotencyKey } });
  } catch {
    view.replaceChildren(h('section', { class: 'card' }, notice('No connection. Check-in needs the network.', 'error'), btn('Try again', () => drawCheckIn(view))));
    return;
  }
  if (res.status >= 500 || res.status === 429) {
    view.replaceChildren(h('section', { class: 'card' }, notice(errorText(res), 'error'), btn('Try again', () => drawCheckIn(view))));
    return;
  }
  sessionStorage.removeItem(CHALLENGE_KEY);
  sessionStorage.removeItem(keyName);
  const r = res.body;
  const granted = r.decision === 'granted';
  const next = r.nextAction === 'register_device' || r.nextAction === 'approve_device' ? btn('Set up this device', () => { tab = 'device'; renderHome(); }) : null;
  view.replaceChildren(h('section', { class: `card result ${granted ? 'granted' : 'denied'}`, role: 'status' },
    h('h2', {}, granted ? 'Checked in' : 'Not checked in'),
    h('p', {}, granted ? 'Welcome in!' : r.message ?? errorText(res)),
    next));
}

// ---- workouts: catalogue + offline outbox ------------------------------------
let catalog: CatalogResponse | null = null;

async function loadCatalog(slug: string): Promise<string | null> {
  const cached = (() => {
    try { return JSON.parse(localStorage.getItem('gymplus.catalog.v1') ?? 'null') as CatalogResponse | null; } catch { return null; }
  })();
  catalog = cached;
  try {
    const res = await api<CatalogResponse>('/api/workouts/exercises', { gym: slug, headers: cached ? { 'if-none-match': `"${cached.version}"` } : {} });
    if (res.status === 200) {
      catalog = res.body;
      try { localStorage.setItem('gymplus.catalog.v1', JSON.stringify(catalog)); } catch { /* quota */ }
    } else if (res.status !== 304 && !cached) {
      return errorText(res);
    }
  } catch {
    if (!cached) return 'The exercise list has not been downloaded to this phone yet. Connect once to get it.';
  }
  return null;
}

async function drawWorkout(view: HTMLElement): Promise<void> {
  const slug = home!.gym.slug;
  const problem = await loadCatalog(slug);
  const sessionKey = `gymplus.workout-session.${slug}`;
  const activeSession = () => local.get(sessionKey);
  const exercises: CatalogExercise[] = catalog?.exercises ?? [];
  const select = h('select', { 'aria-label': 'Exercise' }, ...exercises.map((e) => h('option', { value: e.ref }, e.name)));
  const reps = h('input', { type: 'number', min: '0', max: '1000', value: '10', 'aria-label': 'Reps' });
  const weight = h('input', { type: 'number', min: '0', max: '1000', step: '0.5', value: '20', 'aria-label': 'Weight (kg)' });
  const controls = h('div', { id: 'session-controls' });
  const drawControls = () => {
    const running = activeSession();
    controls.replaceChildren(running
      ? h('div', {},
        h('div', { class: 'row' }, select, reps, h('span', {}, 'reps'), weight, h('span', {}, 'kg')),
        btn('Log set', async () => {
          if (!select.value) return;
          await outbox!.record(slug, running, { type: 'set_logged', data: { exercise_ref: select.value, reps: Number(reps.value), weight_kg: Number(weight.value) } });
          await afterRecord();
        }, 'primary'),
        btn('Finish workout', async () => {
          await outbox!.record(slug, running, { type: 'session_finished', data: {} });
          local.set(sessionKey, null);
          drawControls();
          await afterRecord();
        }))
      : btn('Start workout', async () => {
        const id = crypto.randomUUID();
        await outbox!.record(slug, id, { type: 'session_started', data: {} });
        local.set(sessionKey, id);
        drawControls();
        await afterRecord();
      }, 'primary'));
  };
  const afterRecord = async () => {
    await drawOutbox();
    if (navigator.onLine) await sync?.flush('manual');
  };
  view.replaceChildren(h('div', {},
    h('section', { class: 'card' }, h('h2', {}, 'Workout'),
      problem ? notice(`${problem} You can still log sets for exercises already on this phone.`) : null,
      exercises.length ? null : notice('No exercises on this phone yet.'),
      controls),
    h('section', { class: 'card' }, h('div', { class: 'row' }, h('h2', {}, 'Saved sets'), btn('Sync now', async () => { await outbox!.retry(); await sync?.flush('manual'); await drawOutbox(); })),
      h('ul', { id: 'outbox', class: 'list' })),
    catalog ? h('p', { class: 'fine' }, catalog.source.attribution, ' ', aboutLink()) : null,
  ));
  drawControls();
  await drawOutbox();
}

function describe(e: OutboxEntry): string {
  const ev = e.event;
  if (ev.type === 'set_logged') {
    const name = catalog?.exercises.find((x) => x.ref === ev.data.exercise_ref)?.name ?? ev.data.exercise_ref;
    return `${name}: ${ev.data.reps} × ${ev.data.weight_kg} kg`;
  }
  return ({ session_started: 'Workout started', session_finished: 'Workout finished', set_corrected: 'Set corrected', set_voided: 'Set removed' } as Record<string, string>)[ev.type] ?? ev.type;
}

async function drawOutbox(): Promise<void> {
  const list = document.getElementById('outbox');
  if (!list || !outbox || !home) return;
  const entries = (await outbox.entries(home.gym.slug)).reverse().slice(0, 50);
  list.replaceChildren(...entries.map((e) => {
    const v = entryView(e);
    return h('li', { class: `entry ${v.badge}`, 'data-state': v.badge },
      h('span', { class: `badge ${v.badge}` }, v.badge), ' ', describe(e),
      h('div', { class: 'fine' }, v.message),
      v.badge === 'failed' ? btn('Retry', async () => { await outbox!.retry(v.event_id); await sync?.flush('manual'); await drawOutbox(); }) : null,
      v.can_discard ? btn('Discard', async () => { await outbox!.discard(v.event_id); await drawOutbox(); }, 'link') : null);
  }));
  if (entries.length === 0) list.replaceChildren(h('li', {}, 'Nothing logged yet.'));
}

// ---- device -------------------------------------------------------------------
async function drawDevice(view: HTMLElement): Promise<void> {
  const g = home!;
  const d = g.device;
  const msg = h('div');
  const register = btn(d.state === 'denied' && d.reason === 'device_pending_approval' ? 'Show pairing code' : 'Register this phone', async () => {
    const res = await api<{ outcome: string; pairing?: { code: string; expiresAt: string }; device: DeviceTrustState }>('/api/me/devices', {
      method: 'POST', gym: g.gym.slug, device: true, body: { device_secret: deviceSecret(true), label: deviceLabel() },
    });
    if (res.status >= 400) {
      msg.replaceChildren(notice(errorText(res), 'error'));
      return;
    }
    if (res.body.pairing) {
      msg.replaceChildren(h('p', {}, 'Pairing code for this phone:'), h('p', { class: 'pass-code' }, res.body.pairing.code),
        h('p', { class: 'fine' }, 'Enter it on your current phone (Device → Approve replacement), or show it at reception with your photo ID. It expires in 10 minutes.'));
    } else {
      msg.replaceChildren(notice('This phone is now your trusted device.', 'ok'));
      await reloadHome();
    }
  }, 'primary');
  const code = h('input', { type: 'text', placeholder: 'XXXX-XXXX', 'aria-label': 'Pairing code', autocomplete: 'off' });
  const approveMsg = h('div');
  view.replaceChildren(h('div', {},
    h('section', { class: 'card' }, h('h2', {}, 'This phone'),
      d.state === 'trusted' ? notice('This phone is your trusted device.', 'ok') : notice(DEVICE_DENIAL_COPY[d.reason], 'error'),
      d.state === 'trusted' ? null : register, msg),
    d.state === 'trusted'
      ? h('section', { class: 'card' }, h('h2', {}, 'Approve another phone'),
        h('p', {}, 'Got a new phone? Register it there, then enter the pairing code it shows.'), code,
        btn('Approve replacement', async () => {
          if (!normalizePairingCode(code.value)) {
            approveMsg.replaceChildren(notice('Enter the 8-character code shown on the new phone.', 'error'));
            return;
          }
          const res = await api('/api/me/devices/approve-replacement', { method: 'POST', gym: g.gym.slug, device: true, body: { pairing_code: code.value } });
          approveMsg.replaceChildren(res.status === 200
            ? notice('Approved. The new phone is now your trusted device; this one no longer is.', 'ok')
            : notice(errorText(res), 'error'));
        }), approveMsg)
      : null,
  ));
}

function deviceLabel(): string {
  const ua = navigator.userAgent;
  return (/Android/.test(ua) ? 'Android phone' : /iPhone|iPad/.test(ua) ? 'iPhone' : 'Browser').slice(0, 80);
}

async function reloadHome(): Promise<void> {
  if ((await loadHome()) === 'ok') renderHome();
}

// ---- staff: reception tablet ----------------------------------------------------
async function drawReception(view: HTMLElement): Promise<void> {
  const g = home!;
  if (g.device.state !== 'trusted') {
    view.replaceChildren(notice('This tablet must be a trusted device first (Device tab).', 'error'));
    return;
  }
  const desks = await api<{ desks: { deskRef: string; label: string; active: boolean }[] }>('/api/reception/desks', { gym: g.gym.slug, device: true });
  if (desks.status !== 200) {
    view.replaceChildren(notice(errorText(desks), 'error'));
    return;
  }
  const active = desks.body.desks.filter((d) => d.active);
  const deskKey = `gymplus.desk.${g.gym.slug}`;
  const desk = active.find((d) => d.deskRef === local.get(deskKey)) ?? (active.length === 1 ? active[0] : undefined);
  if (!desk) {
    view.replaceChildren(h('section', { class: 'card' }, h('h2', {}, 'Choose this tablet’s desk'),
      active.length ? h('ul', { class: 'list' }, ...active.map((d) => h('li', {}, btn(d.label, () => { local.set(deskKey, d.deskRef); return drawReception(view); })))) : notice('No active desk. An owner or admin can create one.'),
      g.role === 'owner' || g.role === 'admin' ? createDeskForm(view) : null));
    return;
  }
  const deskRef = desk.deskRef;
  const qr = h('div', { class: 'qr', id: 'qr' });
  const events = h('ul', { class: 'list feed', id: 'feed', 'aria-live': 'polite' });
  const status = h('p', { class: 'fine' });
  view.replaceChildren(
    h('section', { class: 'card' }, h('div', { class: 'row' }, h('h2', {}, desk.label), btn('Change desk', () => { local.set(deskKey, null); return drawReception(view); }, 'link')),
      h('p', {}, 'Members scan this code with their phone camera.'), qr, status),
    h('section', { class: 'card' }, h('h2', {}, 'Check-ins'), events),
  );

  let rotate: ReturnType<typeof setTimeout> | undefined;
  const issue = async () => {
    clearTimeout(rotate);
    let res: ApiResult<{ qr_url: string; ttl_seconds: number }>;
    try {
      res = await api('/api/reception/challenges', { method: 'POST', gym: g.gym.slug, device: true, body: { desk_ref: deskRef } });
    } catch {
      qr.replaceChildren(notice('No connection. The code will come back when the tablet is online.', 'error'));
      rotate = setTimeout(() => void issue(), 5000);
      return;
    }
    if (res.status !== 201) {
      qr.replaceChildren(notice(errorText(res), 'error'));
      rotate = setTimeout(() => void issue(), 10_000);
      return;
    }
    qr.replaceChildren(await qrImage(res.body.qr_url, 'Reception check-in code'));
    // Rotate shortly before expiry, so a member never scans a dead code.
    rotate = setTimeout(() => void issue(), Math.max(3, res.body.ttl_seconds - 3) * 1000);
  };
  const seen = new Set<string>();
  const show = (e: ReceptionEvent, fresh: boolean) => {
    if (seen.has(e.id)) return;
    seen.add(e.id);
    const text = ACCESS_RECEPTION_COPY[e.reason ?? 'granted'];
    events.prepend(h('li', { class: `event ${e.decision}` },
      h('strong', {}, e.memberDisplayName ?? 'Unknown member'), ` — ${text}`,
      e.entitlementExpiresOn ? h('div', { class: 'fine' }, `Plan ends ${e.entitlementExpiresOn}`) : null,
      h('div', { class: 'fine' }, new Date(e.occurredAt).toLocaleTimeString())));
    while (events.children.length > 30) events.lastElementChild?.remove();
    if (fresh) void issue(); // the shown code was just used: show a new one
  };
  const catchUp = async () => {
    const res = await api<{ events: ReceptionEvent[] }>(`/api/reception/events?desk_ref=${deskRef}`, { gym: g.gym.slug, device: true });
    if (res.status === 200) for (const e of [...res.body.events].reverse()) show(e, false);
  };
  const abort = new AbortController();
  let retryMs = 1000;
  const stream = async (): Promise<void> => {
    while (!abort.signal.aborted) {
      try {
        await catchUp();
        const token = await auth.getAccessToken();
        const res = await fetch(`/api/reception/stream?desk_ref=${deskRef}`, {
          headers: { authorization: `Bearer ${token ?? ''}`, 'x-gymplus-gym': g.gym.slug, 'x-gymplus-device': deviceSecret() ?? '' },
          signal: abort.signal,
        });
        if (res.status === 401 || res.status === 403) {
          status.replaceChildren(notice('This tablet is no longer authorised. Sign in again or re-approve the device.', 'error'));
          return;
        }
        if (!res.ok || !res.body) throw new Error(`stream ${res.status}`);
        status.textContent = 'Live';
        retryMs = 1000;
        const ended = await readSse(res.body, (event, data) => {
          if (event === 'access') show(JSON.parse(data) as ReceptionEvent, true);
        });
        if (ended === 'revoked') {
          status.replaceChildren(notice('This tablet is no longer authorised. Sign in again or re-approve the device.', 'error'));
          return;
        }
      } catch {
        if (abort.signal.aborted) return;
        status.textContent = 'Reconnecting…';
      }
      await new Promise((r) => setTimeout(r, retryMs));
      retryMs = Math.min(retryMs * 2, 30_000);
    }
  };
  cleanups.push(() => { abort.abort(); clearTimeout(rotate); });
  void stream();
  await issue();
}

/** Minimal Server-Sent Events reader over fetch (EventSource cannot send the auth headers). */
async function readSse(body: ReadableStream<Uint8Array>, onEvent: (event: string, data: string) => void): Promise<string | null> {
  const reader = body.pipeThrough(new TextDecoderStream() as unknown as ReadableWritablePair<string, Uint8Array>).getReader();
  let buffer = '';
  let last: string | null = null;
  for (;;) {
    const { value, done } = await reader.read();
    if (done) return last;
    buffer += value;
    let cut: number;
    while ((cut = buffer.indexOf('\n\n')) >= 0) {
      const block = buffer.slice(0, cut);
      buffer = buffer.slice(cut + 2);
      let event = 'message';
      const data: string[] = [];
      for (const line of block.split('\n')) {
        if (line.startsWith('event: ')) event = line.slice(7);
        else if (line.startsWith('data: ')) data.push(line.slice(6));
      }
      if (data.length) {
        last = event;
        onEvent(event, data.join('\n'));
      }
    }
  }
}

function createDeskForm(view: HTMLElement): HTMLElement {
  const label = h('input', { type: 'text', placeholder: 'Front desk', 'aria-label': 'Desk name', maxlength: '60' });
  return h('div', {}, label, btn('Create desk', async () => {
    const res = await api('/api/reception/desks', { method: 'POST', gym: home!.gym.slug, device: true, body: { label: label.value.trim() } });
    if (res.status === 201) await drawReception(view);
    else $('flash').replaceChildren(notice(errorText(res), 'error'));
  }));
}

async function qrImage(text: string, alt: string): Promise<HTMLElement> {
  const QR_MODULE = '/vendor/qrcode.mjs';
  const { default: qrcode } = (await import(QR_MODULE)) as { default: (type: number, level: string) => { addData(d: string): void; make(): void; createDataURL(cell?: number, margin?: number): string } };
  const q = qrcode(0, 'M');
  q.addData(text);
  q.make();
  return h('img', { src: q.createDataURL(8, 2), alt, class: 'qr-img', 'data-qr': 'ready' });
}

// ---- staff: device recovery ---------------------------------------------------------
async function drawStaffDevices(view: HTMLElement): Promise<void> {
  const g = home!;
  const res = await api<{ devices: { deviceRef: string; memberName: string | null; label: string | null; registeredAt: string; awaitingCode: boolean }[] }>(
    '/api/staff/devices/pending', { gym: g.gym.slug });
  if (res.status !== 200) {
    view.replaceChildren(notice(errorText(res), 'error'));
    return;
  }
  view.replaceChildren(h('section', { class: 'card' }, h('h2', {}, 'Devices waiting for approval'),
    h('p', { class: 'fine' }, 'Check the member’s ID in person first. Then type the pairing code shown on their new phone.'),
    res.body.devices.length === 0 ? h('p', {}, 'No devices waiting.') : null,
    h('ul', { class: 'list' }, ...res.body.devices.map((d) => {
      const code = h('input', { type: 'text', placeholder: 'XXXX-XXXX', 'aria-label': 'Pairing code', autocomplete: 'off' });
      const checked = h('input', { type: 'checkbox' });
      const reason = h('input', { type: 'text', placeholder: 'Override reason (only if over the switch limit)', 'aria-label': 'Override reason', maxlength: '200' });
      const msg = h('div');
      return h('li', {},
        h('strong', {}, d.memberName ?? 'Member'), ` · ${d.label ?? 'device'} · ${new Date(d.registeredAt).toLocaleString()}`,
        d.awaitingCode ? null : h('div', { class: 'fine' }, 'No live pairing code: ask the member to tap “Show pairing code” on the new phone.'),
        h('div', { class: 'row' }, code, h('label', {}, checked, ' Identity verified in person')), reason,
        btn('Approve device', async () => {
          if (!checked.checked) {
            msg.replaceChildren(notice('Tick “Identity verified in person” after checking their photo ID.', 'error'));
            return;
          }
          const r = await api('/api/staff/devices/recover', {
            method: 'POST', gym: g.gym.slug,
            body: { device_ref: d.deviceRef, pairing_code: code.value, identity_verified_in_person: true, ...(reason.value.trim() ? { override_reason: reason.value.trim() } : {}) },
          });
          msg.replaceChildren(r.status === 200 ? notice('Approved.', 'ok') : notice(errorText(r), 'error'));
        }), msg);
    }))));
}

// ---- owner/admin: gym join QR ------------------------------------------------------
async function drawJoinQr(view: HTMLElement): Promise<void> {
  const g = home!;
  const out = h('div');
  view.replaceChildren(h('section', { class: 'card' }, h('h2', {}, 'Gym join QR'),
    h('p', {}, 'Print or display this code at reception. Making a new code stops the old one working immediately.'),
    btn('Make a new join code', async () => {
      const res = await api<{ join_url: string; expires_at: string | null }>('/api/staff/join-tokens/rotate', { method: 'POST', gym: g.gym.slug, body: {} });
      if (res.status !== 201) {
        out.replaceChildren(notice(errorText(res), 'error'));
        return;
      }
      out.replaceChildren(await qrImage(res.body.join_url, `Join ${g.gym.name}`), h('p', { class: 'fine' }, res.body.expires_at ? `Valid until ${res.body.expires_at}` : 'Valid until replaced or revoked.'));
    }, 'primary'),
    btn('Turn off QR joining', async () => {
      const res = await api<{ revoked: boolean }>('/api/staff/join-tokens/revoke', { method: 'POST', gym: g.gym.slug, body: {} });
      out.replaceChildren(res.status === 200 ? notice(res.body.revoked ? 'QR joining is off.' : 'There was no active join code.', 'ok') : notice(errorText(res), 'error'));
    }),
    out));
}

// ---------------------------------------------------------------------------
// About / Source (AGPL §13 attribution for the openGym module, M-ATTRIB)
// ---------------------------------------------------------------------------
function aboutLink(): HTMLElement {
  const a = h('a', { href: '/about' }, 'About & source');
  a.addEventListener('click', (e) => {
    e.preventDefault();
    history.pushState(null, '', '/about');
    void route();
  });
  return a;
}

function renderAbout(): void {
  const src = catalog?.source;
  const forkUrl = safeHref(src?.modified_source_url) ?? OPENGYM_FORK.repository;
  render(h('section', { class: 'card' }, h('h2', {}, 'About Gymplus'),
    h('p', {}, src?.attribution ?? OPENGYM_ATTRIBUTION),
    h('ul', {},
      h('li', {}, 'Source of the modified openGym module (AGPL-3.0): ', h('a', { href: forkUrl, rel: 'noopener' }, forkUrl),
        src ? ` at commit ${src.modified_source_commit}` : ` (first published commit ${OPENGYM_FORK.published_commit})`),
      h('li', {}, 'Upstream openGym: ', h('a', { href: OPENGYM_PIN.repository, rel: 'noopener' }, OPENGYM_PIN.repository), ` ${OPENGYM_PIN.tag} (${OPENGYM_PIN.commit})`),
      h('li', {}, 'Exercise pictures are Gymplus-approved media or a Gymplus placeholder; openGym’s exercise media is not used.'),
      h('li', {}, 'QR codes: qrcode-generator by Kazuhiko Arase (MIT).')),
    btn('Back', () => { history.pushState(null, '', '/'); return route(); })));
}

// ---------------------------------------------------------------------------
// Boot
// ---------------------------------------------------------------------------
async function boot(): Promise<void> {
  if ('serviceWorker' in navigator) navigator.serviceWorker.register('/sw.js').catch(() => undefined);
  const footer = $('footer');
  footer.replaceChildren(aboutLink(), ' · ', h('a', { href: OPENGYM_FORK.repository, rel: 'noopener' }, 'Source'));
  const config = (await (await fetch('/config.json')).json()) as { supabaseUrl: string; supabaseAnonKey: string };
  auth = new AuthClient(config, localStorage);

  // Fragments carry secrets (join token, challenge, magic-link session): read them once, then drop them from the URL.
  const hash = location.hash.slice(1);
  let trigger: 'start' | 'sign_in' = 'start';
  const fromLink = sessionFromFragment(hash);
  if (fromLink) {
    auth.setSession(fromLink);
    trigger = 'sign_in';
  } else if (location.pathname === '/join' && JOIN_TOKEN_PATTERN.test(hash)) {
    sessionStorage.setItem(JOIN_KEY, hash);
  } else if (location.pathname === '/check-in') {
    const challenge = parseScannedChallenge(hash);
    if (challenge) sessionStorage.setItem(CHALLENGE_KEY, challenge);
  }
  if (location.hash) history.replaceState(null, '', location.pathname);
  window.addEventListener('popstate', () => void route());
  await route(trigger);
}

void boot();
