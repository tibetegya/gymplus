// Neon production cutover preflight (docs/runbooks/NEON_CUTOVER_PREP.md, gate G1).
// Pure and deterministic: it only reads the environment map it is given. No
// network, no database, no files. It never returns or prints a value, only the
// variable name and what is wrong with it, so its output is safe to paste as evidence.
// Passing it does NOT approve go-live: it proves the inputs exist and are shaped
// right; every other gate in the prep runbook and every M-* row still applies.

export interface PreflightCheck {
  readonly ok: boolean;
  readonly name: string;
  readonly detail: string;
}

/** Sign-in options from ADR 0006 §5. Only email-only is implemented in the current PWA. */
export const SIGNIN_DECISIONS = ['email-only', 'email-then-linked-phone', 'self-managed-better-auth'] as const;
export const SUPABASE_DATA_DECISIONS = ['discard', 'migrate'] as const;

/** Every input the live cutover needs, in runbook order. Documented in NEON_CUTOVER_PREP.md §2. */
export const REQUIRED_INPUTS = [
  'CUTOVER_NEON_PROJECT_ID',
  'CUTOVER_NEON_BRANCH',
  'APP_ORIGIN',
  'NEON_AUTH_BASE_URL',
  'GYMPLUS_DATABASE_URL',
  'CUTOVER_SMTP_PROVIDER',
  'CUTOVER_SMTP_SENDER',
  'CUTOVER_SIGNIN_DECISION',
  'CUTOVER_SUPABASE_DATA',
  'CUTOVER_PILOT_PERFORMERS',
  'GYMPLUS_PASS_KEY',
  'OPS_ERASURE_LEDGER',
] as const;

// Template text from .env.example / the runbook left in place, or a reserved example domain.
const PLACEHOLDER = /[<>]|replace-with|\.\.\.|\bexample\.|\.invalid\b|\bTODO\b|\bTBD\b|\bpending\b/i;

// Secrets may legitimately contain any character, so only their non-secret parts are matched.
const placeholderProbe = (name: string, value: string): string =>
  name === 'GYMPLUS_PASS_KEY' ? '' : name === 'GYMPLUS_DATABASE_URL' ? value.replace(/\/\/([^:@/]*):[^@]*@/, '//$1@') : value;

export function cutoverPreflight(env: Readonly<Record<string, string | undefined>>): PreflightCheck[] {
  const checks: PreflightCheck[] = [];
  const add = (ok: boolean, name: string, detail: string) => checks.push({ ok, name, detail });

  // SUPABASE removal is sequenced before deploy (runbook §7.6): any name containing it, in any case
  // and with any prefix (NEXT_PUBLIC_, VITE_, ...), even empty, refuses. Stricter than the boot guard on purpose.
  const leftovers = Object.keys(env).filter((k) => /supabase/i.test(k) && k !== 'CUTOVER_SUPABASE_DATA').sort();
  add(leftovers.length === 0, 'SUPABASE_*', leftovers.length ? `still set: ${leftovers.join(', ')} (remove from the deploy environment)` : 'none set');

  const present: Record<string, string> = {};
  for (const name of REQUIRED_INPUTS) {
    const value = env[name]?.trim();
    if (!value) add(false, name, 'missing');
    else if (/replace-with/i.test(value) || PLACEHOLDER.test(placeholderProbe(name, value))) add(false, name, 'still a placeholder or example value');
    else present[name] = value;
  }

  const url = (name: string): URL | null => (present[name] && URL.canParse(present[name]) ? new URL(present[name]) : null);
  const shape = (name: string, ok: boolean, good: string, bad: string) => {
    if (present[name] !== undefined) add(ok, name, ok ? good : bad);
  };

  const origin = url('APP_ORIGIN');
  // Members reach it over the internet with a public TLS certificate: a DNS name, never an IP literal or reserved name.
  const notPublic = (host: string) => /^\[|^\d+\.\d+\.\d+\.\d+$/.test(host) || /(^|\.)(localhost|local|test|internal|invalid|example|home\.arpa)$/.test(host);
  shape('APP_ORIGIN', !!origin && origin.protocol === 'https:' && origin.origin === present.APP_ORIGIN!.replace(/\/$/, '') && !notPublic(origin.hostname),
    'public https origin', 'must be a bare https origin (no path) on a public DNS name (no localhost, IP address or reserved name)');

  const auth = url('NEON_AUTH_BASE_URL');
  shape('NEON_AUTH_BASE_URL', !!auth && auth.protocol === 'https:' && /\.neon\.tech$/.test(auth.hostname) && /\/auth\/?$/.test(auth.pathname),
    'https Managed Neon Auth URL', 'must be the branch\'s https://…neon.tech/<db>/auth URL');

  const db = url('GYMPLUS_DATABASE_URL');
  if (present.GYMPLUS_DATABASE_URL !== undefined) {
    const problems = [];
    if (!db || !/^postgres(ql)?:$/.test(db.protocol)) problems.push('not a postgres URL');
    else {
      if (/-pooler\./.test(db.hostname)) problems.push('uses the -pooler host (LISTEN needs the direct endpoint)');
      if (decodeURIComponent(db.username) !== 'gymplus_app') problems.push('login role is not gymplus_app');
      // Every occurrence counts: drivers differ on which duplicate wins (pg-connection-string takes the last).
      const modes = db.searchParams.getAll('sslmode');
      if (!modes.length || modes.some((m) => !['require', 'verify-ca', 'verify-full'].includes(m))) problems.push('sslmode is not require/verify-* (every occurrence)');
      if (db.searchParams.getAll('ssl').some((v) => /^(0|false|no|off)$/i.test(v))) problems.push('ssl is turned off');
    }
    add(problems.length === 0, 'GYMPLUS_DATABASE_URL', problems.length ? problems.join('; ') : 'direct endpoint, gymplus_app, TLS required');
  }

  const sender = present.CUTOVER_SMTP_SENDER;
  shape('CUTOVER_SMTP_SENDER', !!sender && /^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(sender) && !/@mail\.myneon\.app$/i.test(sender),
    'custom sender address', 'must be a custom sender address, not the shared Neon development sender');

  const decision = present.CUTOVER_SIGNIN_DECISION;
  if (decision !== undefined) {
    if (!(SIGNIN_DECISIONS as readonly string[]).includes(decision)) add(false, 'CUTOVER_SIGNIN_DECISION', `must be one of ${SIGNIN_DECISIONS.join(', ')}`);
    else if (decision !== 'email-only') add(false, 'CUTOVER_SIGNIN_DECISION', `${decision} needs its own implementation PR before cutover (the PWA ships email OTP only)`);
    else add(true, 'CUTOVER_SIGNIN_DECISION', 'owner chose email sign-in only (record it in M-NEON-AUTH)');
  }

  shape('CUTOVER_SUPABASE_DATA', (SUPABASE_DATA_DECISIONS as readonly string[]).includes(present.CUTOVER_SUPABASE_DATA ?? ''),
    'decision recorded', `must be one of ${SUPABASE_DATA_DECISIONS.join(', ')}`);

  shape('GYMPLUS_PASS_KEY', (present.GYMPLUS_PASS_KEY?.length ?? 0) >= 32, 'at least 32 characters', 'shorter than 32 characters');

  shape('CUTOVER_PILOT_PERFORMERS', (present.CUTOVER_PILOT_PERFORMERS ?? '').split(',').filter((s) => s.trim()).length >= 2,
    'performers named', 'name at least the engineer on deploy and the pilot gym manager, comma-separated');

  return checks;
}

export const preflightPassed = (checks: readonly PreflightCheck[]): boolean => checks.every((c) => c.ok);
