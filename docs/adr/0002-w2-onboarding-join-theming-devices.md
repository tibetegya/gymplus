# ADR 0002 — W2: member onboarding, gym join, theming and device recovery

- Status: accepted (W2, issue #5)
- Date: 2026-12-11
- Builds on: [ADR 0001](0001-w1-foundation-stack-and-tenancy.md) (W1 migration, RLS and policies unchanged)

## Context

W2 adds the member's path into a gym: discover a gym (QR or directory),
authenticate with Supabase Auth, join that gym only, load its theme/rules/
subscription state, and bind a device to the membership with an explicit
replacement and recovery story. The approved thin-pilot model rules out selfie
capture, browser fingerprinting as a security boundary and native HealthKit;
payment webhooks, WhatsApp, hardware, enterprise white-labelling and
multi-branch analytics are out of scope.

## Decision

### 1. Server API first, no UI framework yet

The repository is still scaffold-light, so W2 ships the **server-authoritative
API** (`src/server/onboarding/`) plus **client-safe contracts**
(`src/domain/onboarding.ts`) rather than a Next.js shell. Every authorization
decision is made on the server and in Postgres, and is proven by tests that
run the real request handler (and a real `node:http` server) against
PostgreSQL. The UI does no filtering that security depends on. The PWA shell
can mount `createOnboardingApi()` in Next.js route handlers (one line per
route: map the `Request` to `ApiRequest`), the same way `toNodeHandler()` does.

### 2. Identity and tenant scope

- **Identity** = the `sub` of a verified Supabase Auth access token
  (`createHs256Verifier`, `SUPABASE_JWT_SECRET`). Anonymous Supabase sessions,
  non-`authenticated` roles, wrong audience, `alg` other than HS256 and
  expired tokens are rejected. Projects on asymmetric signing keys plug in a
  JWKS verifier with the same `AuthVerifier` interface. No other claim (gym,
  role, app_metadata) is ever read.
- **Tenant** = W1 `resolveTenantScope` over `gym_memberships`. The client may
  send `x-gymplus-gym: <slug>` only to *choose among its own active
  memberships*; the slug is looked up under the caller's RLS, so a gym they do
  not belong to and a gym that does not exist give the same `403`. A
  multi-gym user without a selector gets `409 select_gym`; scope is never
  guessed. Denials are audited (`tenant.access_denied`).
- **Strict bodies**: unknown fields are rejected with `400 unexpected_field`
  (so `gym_id`, `membership_id`, `user_id`, `role`, `status` can never be
  smuggled in). Query strings are not read by member endpoints.
- Member-facing responses carry **no internal ids** (gyms are identified by
  slug). Staff device-recovery uses a device reference that is checked against
  the staff member's RLS *and* their resolved gym.

### 3. Join flow

```
QR on the wall ──> https://app/join#gpj_…      (token in the fragment: never in server logs)
PWA ── POST /api/join/preview {token} ──> gym name/theme/join mode (anon, rate-limited)
PWA ── Supabase Auth sign-in (phone OTP) ──> access token
PWA ── POST /api/join {via:"qr", token} + Bearer ──> membership in THAT gym (role member)
PWA ── GET /api/me/gym  (x-gymplus-gym: <slug from join response>) ──> theme, rules, subscription, onboarding
```

The **authentication handoff** is stateless: the PWA keeps the token in
session storage across the sign-in redirect and re-presents it; the server
re-validates it on `POST /api/join`. Directory join (`{via:"directory", gym:
<slug>}`) works only for gyms that are listed **and** have
`directory_join_enabled`; others answer `qr_only` and the member must scan the
gym's QR.

Membership creation stays server-only (W1 contract): new rows are inserted by
`service_role` with role `member`, status `active`. An existing *invitation for
the caller* is activated (keeping its role) — the W1-sanctioned "server
activation when the joining member is the authenticated caller". `active` →
`already_member` (idempotent). `suspended`/`ended` → `403`, never silently
revived. The profile row is created if missing; a token for a user unknown to
Supabase Auth fails the profiles→auth.users FK and returns `401`.

Membership does **not** grant gym access: access still requires a live
entitlement (W1 `has_active_entitlement`, used by W4).

### 4. Join tokens (opaque, rotatable, rate-limited)

- Format `gpj_` + 32 random bytes (base64url). No id, slug, gym or sequence.
- Only `SHA-256(token)` is stored (`gym_join_tokens.token_hash`); clients
  cannot read that column even as owners (column-level grant). The plaintext is
  returned once, `Cache-Control: no-store`, to the owner/admin who rotates.
- One `active` token per gym (partial unique index). Rotation marks the old one
  `rotated` in the same transaction; `rotated`/`revoked` are terminal; optional
  `expires_at`. Unknown, malformed, rotated, revoked and expired tokens all
  answer `404 invalid_join_token`; the precise reason goes to the audit trail
  (`join_token.rejected`, attributed to the token's gym when known).
- Rate limits (DB-backed, shared by all instances, digest-keyed so no raw IPs
  or user ids are stored): directory search and previews per address, joins per
  user and per address, and an **invalid-token lockout** per address (5 bad
  tokens / 15 min blocks even valid-token checks from that address). `429`
  carries `Retry-After` and is audited (`rate_limit.exceeded`).
- The client address is whatever the trusted edge passes as `remoteAddress`;
  `X-Forwarded-For` from the client is never trusted (deployment must set it
  from its proxy).

### 5. Theming and configuration

`gyms.theme_config` (W1) is read under the member's RLS and passed through
`sanitizeTheme`: only `primary_color`/`accent_color` (`#RRGGBB`) and an `https`
`logo_url` survive; anything else in the JSON is dropped. House rules and the
device switch limit live in the new `gym_onboarding_settings` (members read
their own gym's row; owners/admins edit). The home payload also carries the
member's subscription state and a role-aware onboarding plan:

| Role | Landing | Steps |
| --- | --- | --- |
| member | `member_home` | profile, device, subscription |
| trainer | `trainer_home` | profile, device |
| staff | `staff_console` | profile, device |
| owner / admin | `staff_console` | profile, device, join_qr |

### 6. Devices: registration, replacement, recovery, switch limit

- The PWA generates a random **device secret** (≥256 bits) once and keeps it
  in its storage; the server stores `SHA-256("gymplus-device:" + secret)` in
  W1's `device_registrations.device_key_hash`. It is a bearer credential bound
  to a membership, not a fingerprint. (A WebCrypto key pair with challenge
  signing is the natural W4/W5 upgrade; the column already holds a key digest.)
- **One trusted device per membership.** The first device ever registered is
  trusted immediately; any later device is `pending`. A newer pending device
  supersedes an older one. A revoked device can never be re-registered.
- **Self-service replacement**: the member approves the pending device *from
  the currently trusted device* (`POST /api/me/devices/approve-replacement`
  with the old device's secret). Old → `revoked`, new → `trusted`.
- **Recovery (lost/broken phone)**: staff/admin/owner of the member's gym
  approve the pending device after an in-person identity check
  (`identity_verified_in_person: true` is mandatory). Staff cannot recover
  their own device, nor a device outside their resolved gym.
- **Switch limit**: every replacement/recovery is written to the append-only
  `device_switches` ledger. At most `device_switch_limit` switches per
  `device_switch_window_days` (fixtures: gym A 2/30d, gym B 1/30d). Over the
  limit, members and staff get `429 device_switch_limit_reached`; an
  owner/admin may override only with a recorded `override_reason`
  (`over_limit = true` in the ledger).
- **Denied states** are explicit and audited (`device.verify_denied`):
  `no_device_presented`, `device_not_registered`, `device_pending_approval`,
  `device_revoked`, `device_mismatch`, each with user-facing copy that names
  the next step (`DEVICE_DENIAL_COPY`).

### 7. Audit events added by W2

Row triggers (W1 `audit_row_change`): `gym_join_token.*`,
`gym_onboarding_settings.*`, `device_switch.created`, plus W1's existing
`gym_membership.*` and `device_registration.*`. Server events
(`recordAuditEvent`, attributed to the acting user): `onboarding.joined`,
`onboarding.join_denied`, `join_token.rejected`, `join_token.rotated`,
`join_token.revoked`, `join_token.manage_denied`, `rate_limit.exceeded`,
`tenant.access_denied`, `device.registered`, `device.verify_denied`,
`device.replaced`, `device.replace_denied`, `device.recovered`,
`device.recovery_denied`. None contains a token, device secret or digest.

## Schema (migration `20261212000000_w2_onboarding.sql`)

| Table | Client SELECT | Client writes | service_role |
| --- | --- | --- | --- |
| `gym_join_tokens` | owner/admin of the gym; **all columns except `token_hash`** | — | SELECT, INSERT, UPDATE |
| `gym_onboarding_settings` | active members of the gym | owner/admin UPDATE of `directory_listed, directory_join_enabled, house_rules, device_switch_limit, device_switch_window_days` | SELECT, INSERT, UPDATE |
| `device_switches` | own rows; owner/admin/staff of the gym | — | SELECT, INSERT (append-only trigger blocks UPDATE/DELETE for everyone) |
| `private.rate_limit_counters` | — | — | only via `private.rate_limit_hit/peek` (EXECUTE to service_role) |

All new tables: RLS enabled, Supabase default privileges revoked, per-command
policies for `authenticated` only, no DELETE grants. The W1 catalog tests
(`tests/db/rls-policies.test.ts`) run over the new tables unchanged.

No W1 table, policy, grant or function was modified. "One trusted device per
membership" is enforced in the W2 server path under a membership row lock, not
by a new constraint on W1's `device_registrations`, so W1's contract (and its
tests) are unaffected.

## Contracts for later units

- **W3**: call `resolveScopeBySlug(pool, userId, selector)` (or W1
  `resolveTenantScope`) to scope workout endpoints; reject unknown body
  fields as `api.ts` does; theme via `sanitizeTheme`.
- **W4** (reception QR / live pass): require
  `deviceTrustState(...) = trusted` for the presenting device *and*
  `private.has_active_entitlement(membership_id)`; record outcomes with
  `recordAuditEvent`. A device revoked by replacement/recovery is immediately
  untrusted. If W4 needs proof-of-possession beyond a bearer secret, upgrade
  `device_key_hash` to a public-key digest and add a challenge endpoint.
- **W5**: rate-limit tuning lives in `DEFAULT_RATE_LIMITS`; trusted-proxy
  configuration for `remoteAddress` must be part of the deployment runbook.

## Consequences

- W2 authorization is provable without a UI; the PWA shell is a thin client.
- API tests commit real writes, so each test file runs on its own clone of a
  template database (`tests/helpers/onboarding.ts`); W1's rolled-back tests
  keep their shared fixture database.
- Device trust is only as strong as the PWA's storage of the device secret;
  this matches the approved thin-pilot model and is documented above.
