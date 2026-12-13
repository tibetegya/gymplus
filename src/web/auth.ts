// Managed Neon Auth (Better Auth) session for the PWA (client-safe), over its
// REST routes with credentialed CORS, so the build-free shell needs no SDK
// (ADR 0006 §4):
//   * email one-time code: POST /email-otp/send-verification-otp, then
//     POST /sign-in/email-otp, which sets Neon Auth's own session cookie;
//   * GET /token turns that cookie into a 15-minute EdDSA JWT, the only thing
//     the Gymplus server accepts (Bearer). It is re-fetched before expiry.
// Phone (SMS) sign-in is NOT available: Managed Neon Auth has no phone-first
// sign-up (ADR 0006 §5, owner decision M-NEON-AUTH pending).
// The server only ever trusts the verified token's `sub` (ADR 0002 §2); the
// `sub` decoded here is used solely to partition this phone's local storage.

export interface Session {
  accessToken: string;
  /** Epoch ms. */
  expiresAt: number;
  userId: string;
}

export interface AuthConfig {
  /** NEON_AUTH_BASE_URL of the branch, e.g. https://ep-….neonauth….aws.neon.tech/neondb/auth */
  authUrl: string;
  /** `npm run dev` / browser smoke only: accept `#access_token=` sign-in links. */
  devLinks?: boolean;
}

type KeyValueStore = Pick<Storage, 'getItem' | 'setItem' | 'removeItem'>;

const SESSION_KEY = 'gymplus.session.v2';
/** The pre-Neon session (access + refresh token). Deleted on sight: it must not outlive the migration. */
const LEGACY_SESSION_KEY = 'gymplus.session.v1';
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function claims(token: string): { sub?: unknown; exp?: unknown } | null {
  try {
    const payload = token.split('.')[1] ?? '';
    return JSON.parse(atob(payload.replace(/-/g, '+').replace(/_/g, '/'))) as { sub?: unknown; exp?: unknown };
  } catch {
    return null;
  }
}

/** Unverified read of the token's `sub` (local partitioning only). */
export function tokenSubject(token: string): string | null {
  const sub = claims(token)?.sub;
  return typeof sub === 'string' && UUID.test(sub) ? sub.toLowerCase() : null;
}

function toSession(token: unknown, now: number, expiresIn?: number): Session | null {
  if (typeof token !== 'string') return null;
  const userId = tokenSubject(token);
  if (!userId) return null;
  const exp = Number(claims(token)?.exp);
  const expiresAt = expiresIn !== undefined && Number.isFinite(expiresIn) && expiresIn > 0
    ? now + expiresIn * 1000
    : Number.isFinite(exp) && exp > 0 ? exp * 1000 : now + 900_000;
  return { accessToken: token, expiresAt, userId };
}

/** Dev sign-in link (`npm run dev`): `#access_token=...&expires_in=...`. Only honoured when AuthConfig.devLinks. */
export function sessionFromFragment(hash: string, now: number = Date.now()): Session | null {
  if (!hash.includes('access_token=')) return null;
  const params = new URLSearchParams(hash.replace(/^#/, ''));
  const expiresIn = Number(params.get('expires_in'));
  return toSession(params.get('access_token'), now, Number.isFinite(expiresIn) && expiresIn > 0 ? expiresIn : undefined);
}

export function contactKind(contact: string): 'email' | 'phone' | null {
  if (/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(contact)) return 'email';
  if (/^\+[1-9]\d{7,14}$/.test(contact)) return 'phone';
  return null;
}

export const PHONE_SIGN_IN_UNAVAILABLE = 'Sign-in by phone is not available yet. Enter your email address.';

export class AuthClient {
  readonly #config: AuthConfig;
  readonly #store: KeyValueStore;
  readonly #fetch: typeof globalThis.fetch;
  readonly #now: () => number;
  #session: Session | null;
  #refreshing: Promise<Session | null> | null = null;

  constructor(config: AuthConfig, store: KeyValueStore, options: { fetch?: typeof globalThis.fetch; now?: () => number } = {}) {
    this.#config = { ...config, authUrl: config.authUrl.replace(/\/+$/, '') };
    this.#store = store;
    this.#fetch = options.fetch ?? ((...args) => globalThis.fetch(...args));
    this.#now = options.now ?? Date.now;
    this.#session = null;
    store.removeItem(LEGACY_SESSION_KEY);
    try {
      const saved = JSON.parse(store.getItem(SESSION_KEY) ?? 'null') as Session | null;
      if (saved && typeof saved.accessToken === 'string' && tokenSubject(saved.accessToken) === saved.userId) this.#session = saved;
    } catch {
      this.#session = null;
    }
  }

  get session(): Session | null {
    return this.#session;
  }

  get devLinks(): boolean {
    return this.#config.devLinks === true;
  }

  setSession(session: Session | null): void {
    this.#session = session;
    if (session) this.#store.setItem(SESSION_KEY, JSON.stringify(session));
    else this.#store.removeItem(SESSION_KEY);
  }

  // credentials: 'include' carries Neon Auth's own (partitioned, HttpOnly) session cookie; JS never sees it.
  #auth(path: string, body?: unknown): Promise<Response> {
    return this.#fetch(`${this.#config.authUrl}${path}`, body === undefined
      ? { method: 'GET', credentials: 'include' }
      : { method: 'POST', credentials: 'include', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
  }

  /** Sends a one-time sign-in code by email. Phone numbers are refused (no SMS sign-in on Neon Auth). */
  async sendCode(contact: string): Promise<void> {
    const kind = contactKind(contact);
    if (kind === 'phone') throw new Error(PHONE_SIGN_IN_UNAVAILABLE);
    if (!kind) throw new Error('Enter your email address, like you@example.com.');
    const res = await this.#auth('/email-otp/send-verification-otp', { email: contact, type: 'sign-in' });
    if (!res.ok) throw new Error(res.status === 429 ? 'Too many attempts. Wait a minute and try again.' : 'Could not send the code. Try again.');
  }

  async verifyCode(contact: string, code: string): Promise<Session> {
    if (contactKind(contact) !== 'email') throw new Error('Enter your email address.');
    const res = await this.#auth('/sign-in/email-otp', { email: contact, otp: code.trim() });
    const session = res.ok ? await this.#fetchToken() : null;
    if (!session) throw new Error('That code is not valid or has expired.');
    this.setSession(session);
    return session;
  }

  async #fetchToken(): Promise<Session | null> {
    const res = await this.#auth('/token');
    if (!res.ok) return null;
    return toSession(((await res.json()) as { token?: unknown }).token, this.#now());
  }

  /** Current access token, refreshed a minute before expiry; null when signed out. */
  async getAccessToken(): Promise<string | null> {
    const s = this.#session;
    if (!s) return null;
    if (s.expiresAt - 60_000 > this.#now()) return s.accessToken;
    this.#refreshing ??= this.#refresh(s).finally(() => {
      this.#refreshing = null;
    });
    return (await this.#refreshing)?.accessToken ?? null;
  }

  async #refresh(s: Session): Promise<Session | null> {
    let res: Response;
    try {
      res = await this.#auth('/token');
    } catch {
      return s; // offline: keep the session; the server answers 401 if the token really expired
    }
    if (!res.ok) {
      if (res.status >= 400 && res.status < 500) this.setSession(null);
      return res.status >= 500 ? s : null;
    }
    const next = toSession(((await res.json().catch(() => ({}))) as { token?: unknown }).token, this.#now());
    // A refresh can never switch the account on this phone.
    if (!next || next.userId !== s.userId) {
      this.setSession(null);
      return null;
    }
    this.setSession(next);
    return next;
  }

  /** Forgets the session here and ends the Neon Auth session (best effort when offline). */
  signOut(): void {
    this.setSession(null);
    void this.#auth('/sign-out', {}).catch(() => undefined);
  }
}
