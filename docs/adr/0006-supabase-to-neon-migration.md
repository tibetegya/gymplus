# ADR 0006: Supabase to Neon (Lakebase Postgres + Managed Neon Auth)

- Status: **Accepted for staging. Production cutover BLOCKED** (see §9 and
  `M-NEON-CUTOVER` / `M-NEON-AUTH` in the [release gate](../release/PHASE1_RELEASE_GATE.md))
- Date: 2026-12-13
- Target: Neon project `aged-base-68131575` (`gymplus`), region `aws-eu-central-1`,
  PostgreSQL 16 (observed `PostgreSQL 16.16`), no IP Allow / Private Networking
- Supersedes: the Supabase parts of ADR 0001 §stack, ADR 0002 §2 (Auth handoff),
  ADR 0004 (Supabase Realtime transport), ADR 0005 (erasure "Auth identity" step)

## 1. Inventory of Supabase dependencies on `main` (2fa2998)

Evidence: `grep -rIn -i 'supabase\|auth\.uid\|auth\.users\|service_role\|anon\b\|postgrest\|jwt'`
over the tree, plus reading every hit. There was **no `@supabase/*` package**: the
server already used `pg` directly, and the PWA called the Auth REST API by hand.

| # | Dependency on `main` | Where | Disposition in this PR |
| --- | --- | --- | --- |
| 1 | Supabase Auth sign-in (SMS + email OTP via `/auth/v1/otp`, `/verify`, refresh, `#access_token` magic links) | `src/web/auth.ts`, `src/web/app.ts` | Replaced by Managed Neon Auth email OTP (§4). **SMS sign-in has no Neon equivalent** (§5) |
| 2 | Server JWT verification: issuer `$SUPABASE_URL/auth/v1`, aud/role `authenticated`, ES256/RS256 JWKS, legacy HS256 secret | `src/server/onboarding/auth.ts`, `src/server/main.ts` | EdDSA-only JWKS verifier for Neon Auth; HS256 path deleted (§2) |
| 3 | Roles `anon` / `authenticated` / `service_role`, `auth.uid()` / `auth.role()` / `auth.jwt()` used by every RLS policy (17 `auth.uid()` uses) | `db/migrations/*`, previously provided by the platform (tests: shim) | Now a real migration, `20261210000000_platform_baseline.sql` (§3) |
| 4 | `auth.users` as FK target (profiles, memberships, audit actor columns, tokens) | W1, W2, W4 migrations | Gymplus-owned id registry, filled from `neon_auth."user"` by `private.register_identity` (§3) |
| 5 | PostgREST / Data API | none: no `from()` client, `db-context.ts` only *emulates* the claim GUC | **Data API not enabled** (§7) |
| 6 | Service-role key (`SUPABASE_SERVICE_ROLE_KEY`) | `src/server/env.ts` (guard only; no runtime caller) | Removed. Service paths are `SET ROLE service_role` over the server's own connection, as before |
| 7 | Supabase Realtime (`supabase_realtime` publication, `postgres_changes`) | W4 migration (guarded `if exists`), shim, `M-REALTIME` | Dropped. The PWA already used the self-hosted LISTEN/NOTIFY + SSE feed (§6) |
| 8 | Env names `SUPABASE_URL`, `SUPABASE_ANON_KEY`, `NEXT_PUBLIC_SUPABASE_*`, `SUPABASE_JWT_SECRET`, `SUPABASE_SERVICE_ROLE_KEY` | `.env.example`, `main.ts`, docs, tests | Replaced by `NEON_AUTH_BASE_URL` + `GYMPLUS_DATABASE_URL`; startup **refuses** any leftover `SUPABASE_*` |
| 9 | Test shim emulating Supabase | `supabase/tests/supabase_shim.sql` | `db/tests/test_shim.sql`: only a `neon_auth."user"` stand-in and the worst-case permissive default privileges |
| 10 | Directory layout and runbook commands (`supabase db push`, dashboard restore/PITR, Auth admin API for erasure) | `supabase/`, `docs/runbooks/OPERATIONS.md` | `db/`; Neon branch/restore/CLI equivalents (OPERATIONS §3, §6, §7) |
| 11 | Release-gate rows naming Supabase (M-DEPLOY, M-SECRETS, M-REALTIME, M-ERASE) | `docs/release/PHASE1_RELEASE_GATE.md` | Re-targeted to Neon; two new blockers `M-NEON-AUTH`, `M-NEON-CUTOVER` |

Untouched and still true: tenant scope from `gym_memberships` via RLS, device trust,
access decisions, audit triggers, erasure tombstones + off-database ledger, the offline
outbox protocol, the openGym/AGPL boundary, the P1 `sales` schema.

## 2. Token contract (verified live on the dev branch)

Observed on branch `supabase-to-neon` (Neon Auth enabled with `neon neon-auth enable`,
a throwaway email/password user created and deleted again):

- JWKS `…/neondb/auth/.well-known/jwks.json`: one `OKP`/`Ed25519` key, `alg: EdDSA`, `kid` set.
- `GET /token` with the session cookie returns `{ token }`; header `{alg: EdDSA, kid}`;
  `iss` = `aud` = **origin** of the Auth URL; `sub` = `id` = UUID; `role: authenticated`;
  `banned: false`; `exp - iat = 900` s.
- `GET /token` with `Authorization: Bearer <session token>` → **401**: the session is
  cookie-only (`__Secure-neon-auth.session_token`, `SameSite=None; Secure; Partitioned`).
- Credentialed CORS preflight for `/sign-in/email-otp`, `/email-otp/send-verification-otp`,
  `/token`, `/sign-out` answers `access-control-allow-origin: <trusted origin>` +
  `allow-credentials: true`; `/sign-in/email-otp` with a bad code → `400 INVALID_OTP`.

Server (`src/server/onboarding/auth.ts`): `NEON_AUTH_BASE_URL` → issuer = its origin,
JWKS = `<base>/.well-known/jwks.json`; accepts only `EdDSA` with a published `kid`;
requires `iss`, `aud` ∋ issuer, `role = authenticated`, unexpired `exp`, UUID `sub`;
rejects `banned: true` and `is_anonymous: true`. Only `sub` is used. Key rotation reuses
the existing cached/rate-limited JWKS refetch.

## 3. Database: baseline roles and identity registry

- `20261210000000_platform_baseline.sql` (sorts first): `anon`, `authenticated`
  (NOLOGIN, no BYPASSRLS), `service_role` (NOLOGIN, BYPASSRLS), `GRANT … WITH SET TRUE`
  to the migrating role (PG16 does not self-grant SET; `createrole_self_grant` is empty
  on Neon), schema `auth` with `auth.jwt()/uid()/role()` reading `request.jwt.claims`,
  and `auth.users(id, email, created_at)` where production rows hold **only the id**.
  `neondb_owner` on Neon has `CREATEROLE` and `BYPASSRLS`, which this requires (checked).
- The baseline is also where the Neon Auth prerequisite lives: it **fails before creating
  anything** unless `neon_auth."user"` and `neon_auth.account` exist, so a branch without
  Neon Auth can never end up with a partly applied schema that looks finished.
  `npm run neon:smoke` additionally checks a per-migration ledger
  (`MIGRATION_MARKERS` in `scripts/lib/migrations.ts`) and fails on a partial schema
  instead of reporting "all migrations applied" (`tests/db/neon-smoke.test.ts`).
- `20261216000000_neon_identity.sql`: `private.register_identity(uuid)` (SECURITY
  DEFINER, `search_path=''`, EXECUTE to `service_role` only) returns true **only if**
  Neon Auth has that user **right now**, not banned, with `emailVerified = true` and
  **no password (`credential`) account**; only then is the id copied into `auth.users`.
  It reads `neon_auth` on every call, so a ban or deletion in Neon Auth stops the next
  join or invitation acceptance even for an id registered earlier. Join calls it before
  creating the profile, so a validly signed token for an unknown, banned, deleted or
  unverified user gets 401 (the W2 guarantee). The server verifier also rejects any
  token whose `emailVerified` claim is not `true`.
- Why the email and password checks: with email/password sign-up on, anyone can
  create an account for someone else's address and get a (valid, signed) token for it
  before the owner ever signs in (account pre-hijacking). Gymplus signs in by email code
  only, so it refuses unverified tokens and any user holding a password account, and
  email/password sign-in must be **disabled** on every branch (OPERATIONS §2,
  `M-NEON-AUTH`); `npm run neon:smoke` warns while it is on. Observed live (§8): when the
  real owner later verifies the address by code, Neon Auth itself deletes the squatter's
  password account and ends their session; Gymplus does not depend on that.
  We do not add triggers or FKs into `neon_auth`: Neon manages that schema.
- Operators who invite or seed a user who has not joined yet run
  `select private.register_identity('<uuid>')` first (OPERATIONS §3).
- The migrations already in `main` are unchanged except for their directory.

## 4. PWA sign-in

The PWA is build-free (type-stripped modules, no bundler), so the `@neon/auth` SDK
cannot be imported as is. `src/web/auth.ts` calls the same Better Auth routes the
SDK uses, verified in §2: `POST /email-otp/send-verification-otp {email, type:"sign-in"}`,
`POST /sign-in/email-otp {email, otp}`, `GET /token`, `POST /sign-out`, all with
`credentials: "include"`. The JWT (15 min) is refreshed from `/token` a minute before
expiry; 401 signs out; offline/5xx keeps the session; a refresh can never switch the
account. Sessions are stored under a new key (`gymplus.session.v2`), so every Supabase
session on a phone is ignored and the member signs in again. `#access_token=` sign-in
links work only when `/config.json` says `devLinks: true`, which only `npm run dev`
and the browser smoke set. CSP `connect-src` is `'self'` + the Neon Auth origin.

Risk accepted for staging: relying on a partitioned third-party cookie
(`Partitioned` / CHIPS) on the Neon Auth host. Must be proven on the pilot's real
phones (Android Chrome and iOS Safari) in `M-NEON-AUTH`. Fallback if it fails: a
same-origin `/api/auth/*` proxy on the Gymplus server (what `@neon/auth/next` does).

## 5. Missing capability: SMS sign-in (owner decision required)

Supabase Auth gave Gymplus **phone-first SMS OTP**, the expected sign-in for Kampala
members. Managed Neon Auth has **no phone-first sign-up**: its Phone Number plugin only
lets an *existing* user link a number, then sign in, and needs our own `send.otp`
webhook and SMS provider (neon-auth plugin matrix, checked 2026-10-30; Neon's Supabase
migration guide lists phone/SMS as unsupported). This PR therefore ships **email OTP
only** and the PWA refuses phone numbers with an explicit message. Options for the owner
(`M-NEON-AUTH`):

1. Accept email-only sign-in for the pilot (simplest; check every pilot member has email).
2. Email first, then link a phone via the Phone Number plugin + an SMS webhook (Uganda
   SMS provider, cost, delivery SLAs) for later sign-ins.
3. Self-managed Better Auth with phone-number sign-up on our own host (more code and
   ops; only after confirming the installed Better Auth version documents that flow).

Do not cut over production until one is chosen and verified on real phones.

## 6. Realtime

Supabase Realtime was never used by the PWA (W4 shipped LISTEN/NOTIFY + SSE). On Neon,
`LISTEN` needs the **direct** endpoint (the `-pooler` host is PgBouncer in transaction
mode), so `GYMPLUS_DATABASE_URL` must be the non-pooled connection string. The W4
migration's guarded `alter publication supabase_realtime …` is a no-op (no such
publication). Neon Realtime (`preview.realtime`) is not adopted; `M-REALTIME` now
verifies the SSE feed on the real deployment.

## 7. Data API and serverless driver

The Data API stays **off** (`neon.ts` declares only `auth: true`). Nothing in Gymplus
calls PostgREST; turning it on would expose every table to browsers through Neon's own
`authenticated` role and make RLS the only barrier against direct browser SQL, which is
the shape Neon advises against for new work. The long-running Node server keeps `pg`
(TCP, pooled per process, LISTEN capable); `@neondatabase/serverless` adds nothing here.

## 8. Verification done in this PR

- `npm run lint`, `npm test` (512 tests; browser smoke in CI with `REQUIRE_BROWSER_SMOKE=1`),
  `npm run db:verify` on local postgres:16-alpine.
- CI (GitHub Actions, postgres:16 service, headless Chrome required): 514/514 tests,
  `db:verify` OK. One earlier CI run had a single unexplained "unexpected API error"
  in `tests/api/w5-concurrency.test.ts` that did not recur in CI or in repeated
  local runs; that test now names the error if it ever happens again.
- The same `npm test` with `DATABASE_URL` = the Neon **dev branch** (`supabase-to-neon`,
  branched from `main`, linked with `--no-env-pull`), run from a workstation about
  170 ms RTT from `eu-central-1`. It ran into the 25-minute cap. Every suite passed
  except (a) the realtime-feed tests that require delivery within 3 s of a
  multi-query check-in (LISTEN/NOTIFY itself was measured at one RTT on the branch,
  and the SSE-over-HTTP feed test **passed**), and (b) the lock-interleaving test that
  needs superuser `SET deadlock_timeout`, which Neon does not grant. Neither is a
  behaviour difference. The production app runs next to the database, not 170 ms away.
- `npm run db:verify` with `DATABASE_URL` = the Neon dev branch: `result: OK`
  (per-migration build, `pg_dump`/`pg_restore` round trip, equal digests; erasure
  survives the restore after ledger replay: `check_in: denied:membership_inactive`).
- `npm run neon:smoke` against that branch's `neondb` (real Neon Auth, no shim, no seeds):
  migrations apply in order; roles are NOLOGIN and only `service_role` bypasses RLS;
  every public table has RLS; no publication; anon reads no gyms; `register_identity`
  refuses unknown ids, registers a real Neon Auth id, and is not callable by
  `authenticated`; audit triggers present.
- PR #14 review fixes, on a **fresh** branch `pr14-review-fixes` (child of `main`,
  Neon Auth enabled, nothing else applied): `neon:smoke` without `NEON_SMOKE_APPLY`
  refused the empty schema; with it, "all 8 migrations applied in order"; re-run
  "ledger complete"; every check ok, including a real verified password-less user
  registered and an unverified password user refused. `db:verify` against the branch:
  `result: OK`. Live Neon Auth JWTs (EdDSA, 900 s) against the server verifier and
  `register_identity`, throwaway `@example.invalid` users (the OTP was written into the
  pending `neon_auth.verification` row as owner, standing in for the mailbox):
  - password sign-up, unverified: token `emailVerified=false` → verifier **rejects**;
    `register_identity` false.
  - same address after the owner's email-code sign-in: `emailVerified=true` → accepted;
    Neon Auth had deleted the password account (0 left), the squatter's old session
    `/token` → 401 and password sign-in → 401; `register_identity` true.
  - email-code user: accepted, registered. Banned (`banned=true`): `register_identity`
    false and Neon Auth refuses OTP sign-in (403). Deleted with `neon neon-auth user
    delete`: `register_identity` false. Sign-out: `/token` → 401.
  - after `neon neon-auth config email-password update --enabled false`: password
    sign-up → 400, email-code sign-in still works, `neon:smoke` prints no WARN.
  - `neon neon-auth user create` makes an unverified user with an (empty) `credential`
    account: `register_identity` refuses it until the person signs in by code.
- Not verified (needs a mailbox and real phones): an end-to-end email OTP sign-in in a
  browser, partitioned-cookie behaviour on iOS/Android, production SMTP.

## 9. Cutover plan and exact next actions (production stays BLOCKED)

The executable version of this plan, with owners, evidence, go/no-go gates,
rollback checkpoints and the env-only `npm run neon:cutover-preflight`, is
[NEON_CUTOVER_PREP.md](../runbooks/NEON_CUTOVER_PREP.md). The role in step 3 is
`db/ops/gymplus_app_role.sql`.

User IDs and password hashes are **not portable**. Supabase Auth ids are not Neon
Auth ids, and Gymplus never had passwords. Pilot go-live never happened (every M-*
row is unsigned), so the plan is **re-authentication, not identity migration**:

1. Owner decides §5 (`M-NEON-AUTH`).
2. On the Neon `main` (production) branch: `neon neon-auth enable --branch main`;
   configure **custom SMTP** (shared `auth@mail.myneon.app` is for development);
   keep "sign-up" enabled for email OTP; add the production origin as a trusted domain
   (`neon neon-auth domain add https://<app origin>`); disable localhost
   (`neon neon-auth domain allow-localhost disable`); **disable email/password
   sign-in** (`neon neon-auth config email-password update --enabled false`, §3).
3. Create a least-privilege login role for the app runtime (not `neondb_owner`, which
   has BYPASSRLS): `create role gymplus_app login password …; grant anon, authenticated,
   service_role to gymplus_app with set true, inherit false;` plus `grant connect`, and
   use it in `GYMPLUS_DATABASE_URL` (direct endpoint). Keep `neondb_owner` for migrations.
4. Apply `db/migrations/*.sql` in order on a **child branch of production** first, run
   `npm run neon:smoke` there, review `neon diff`, then apply to production.
   **Rollback**: before applying, note the production branch's current LSN/time
   (`neon branches get main`); if the apply or the post-apply smoke fails, restore
   the branch to that point instead of hand-written down-migrations:
   `neon branches restore main ^self@<timestamp> --preserve-under-name main_pre_rollback_<YYYYMMDD>`
   (the flag is mandatory for `^self` and keeps the pre-rollback state as that
   backup branch). Then keep the old build serving until the cause is fixed on a
   child branch.
5. If any Supabase data must survive (only if pilot rehearsal data was entered there):
   export `public`/`private` from Supabase with `pg_dump --data-only`, map each old
   Supabase user id to the new Neon Auth id **after** the person signs in once
   (match on verified email, recorded by an operator), rewrite FK columns in one
   reviewed SQL transaction on a Neon branch, run `npm run db:verify`-style
   fingerprint checks, then promote. Otherwise start clean.
6. Before switching DNS, every phone must have flushed its outbox on the old build
   (the outbox is partitioned by user id; entries under a Supabase id cannot sync under
   a new Neon id). Announce the cutover; verify `pending = 0` in the PWA.
7. Remove every `SUPABASE_*` from the deploy environment (startup refuses them), set
   `NEON_AUTH_BASE_URL` and `GYMPLUS_DATABASE_URL`, deploy, then execute every M-* row
   on Neon. Only then may the gate headline change.
8. Decommission the Supabase project after the backup/erasure retention window, and
   replay `OPS_ERASURE_LEDGER` entries made under Supabase ids (none expected).
