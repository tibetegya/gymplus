// Supabase Auth session for the PWA (client-safe), over the Auth REST API so
// the shell needs no SDK: one-time code by SMS or email (POST /otp, /verify),
// magic-link redirects (#access_token=... fragment) and refresh-token renewal.
// The server only ever trusts the verified token's `sub` (ADR 0002 §2); the
// `sub` decoded here is used solely to partition this phone's local storage.

export interface Session {
  accessToken: string;
  refreshToken: string | null;
  /** Epoch ms. */
  expiresAt: number;
  userId: string;
}

export interface AuthConfig {
  supabaseUrl: string;
  supabaseAnonKey: string;
}

type KeyValueStore = Pick<Storage, 'getItem' | 'setItem' | 'removeItem'>;

const SESSION_KEY = 'gymplus.session.v1';
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** Unverified read of the token's `sub` (local partitioning only). */
export function tokenSubject(token: string): string | null {
  try {
    const payload = token.split('.')[1] ?? '';
    const json = JSON.parse(atob(payload.replace(/-/g, '+').replace(/_/g, '/'))) as { sub?: unknown };
    return typeof json.sub === 'string' && UUID.test(json.sub) ? json.sub.toLowerCase() : null;
  } catch {
    return null;
  }
}

function toSession(body: { access_token?: unknown; refresh_token?: unknown; expires_in?: unknown }, now: number): Session | null {
  if (typeof body.access_token !== 'string') return null;
  const userId = tokenSubject(body.access_token);
  if (!userId) return null;
  const expiresIn = Number(body.expires_in);
  return {
    accessToken: body.access_token,
    refreshToken: typeof body.refresh_token === 'string' && body.refresh_token ? body.refresh_token : null,
    expiresAt: now + (Number.isFinite(expiresIn) && expiresIn > 0 ? expiresIn : 3600) * 1000,
    userId,
  };
}

/** A Supabase magic-link / implicit redirect: `#access_token=...&refresh_token=...&expires_in=...`. */
export function sessionFromFragment(hash: string, now: number = Date.now()): Session | null {
  if (!hash.includes('access_token=')) return null;
  const params = new URLSearchParams(hash.replace(/^#/, ''));
  return toSession({ access_token: params.get('access_token'), refresh_token: params.get('refresh_token'), expires_in: params.get('expires_in') }, now);
}

export function contactKind(contact: string): 'email' | 'phone' | null {
  if (/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(contact)) return 'email';
  if (/^\+[1-9]\d{7,14}$/.test(contact)) return 'phone';
  return null;
}

export class AuthClient {
  readonly #config: AuthConfig;
  readonly #store: KeyValueStore;
  readonly #fetch: typeof globalThis.fetch;
  readonly #now: () => number;
  #session: Session | null;
  #refreshing: Promise<Session | null> | null = null;

  constructor(config: AuthConfig, store: KeyValueStore, options: { fetch?: typeof globalThis.fetch; now?: () => number } = {}) {
    this.#config = config;
    this.#store = store;
    this.#fetch = options.fetch ?? ((...args) => globalThis.fetch(...args));
    this.#now = options.now ?? Date.now;
    this.#session = null;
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

  setSession(session: Session | null): void {
    this.#session = session;
    if (session) this.#store.setItem(SESSION_KEY, JSON.stringify(session));
    else this.#store.removeItem(SESSION_KEY);
  }

  async #auth(path: string, body: unknown): Promise<Response> {
    return this.#fetch(`${this.#config.supabaseUrl}/auth/v1${path}`, {
      method: 'POST',
      headers: { apikey: this.#config.supabaseAnonKey, 'content-type': 'application/json' },
      body: JSON.stringify(body),
    });
  }

  /** Sends a one-time code by SMS (E.164 phone) or email. */
  async sendCode(contact: string): Promise<void> {
    const kind = contactKind(contact);
    if (!kind) throw new Error('Enter a phone number like +256700000000 or an email address.');
    const res = await this.#auth('/otp', { [kind]: contact, create_user: true });
    if (!res.ok) throw new Error(res.status === 429 ? 'Too many attempts. Wait a minute and try again.' : 'Could not send the code. Try again.');
  }

  async verifyCode(contact: string, code: string): Promise<Session> {
    const kind = contactKind(contact);
    if (!kind) throw new Error('Enter a phone number or an email address.');
    const res = await this.#auth('/verify', { type: kind === 'phone' ? 'sms' : 'email', [kind]: contact, token: code.trim() });
    const session = res.ok ? toSession((await res.json()) as Record<string, unknown>, this.#now()) : null;
    if (!session) throw new Error('That code is not valid or has expired.');
    this.setSession(session);
    return session;
  }

  /** Current access token, refreshed a minute before expiry; null when signed out. */
  async getAccessToken(): Promise<string | null> {
    const s = this.#session;
    if (!s) return null;
    if (s.expiresAt - 60_000 > this.#now() || !s.refreshToken) return s.accessToken;
    this.#refreshing ??= this.#refresh(s).finally(() => {
      this.#refreshing = null;
    });
    return (await this.#refreshing)?.accessToken ?? null;
  }

  async #refresh(s: Session): Promise<Session | null> {
    let res: Response;
    try {
      res = await this.#auth('/token?grant_type=refresh_token', { refresh_token: s.refreshToken });
    } catch {
      return s; // offline: keep the session; the server answers 401 if the token really expired
    }
    if (!res.ok) {
      if (res.status >= 400 && res.status < 500) this.setSession(null);
      return res.status >= 500 ? s : null;
    }
    const next = toSession((await res.json()) as Record<string, unknown>, this.#now());
    // A refresh can never switch the account on this phone.
    if (!next || next.userId !== s.userId) {
      this.setSession(null);
      return null;
    }
    this.setSession(next);
    return next;
  }

  signOut(): void {
    this.setSession(null);
  }
}
