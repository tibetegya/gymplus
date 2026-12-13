# ADR 0002 — W2: member onboarding, gym join, theming and device recovery

- Status: accepted (W2, issue #5)
- Date: 2026-12-11
- Auth platform superseded by [ADR 0006](0006-supabase-to-neon-migration.md) (Neon Auth, EdDSA tokens); the join, tenancy and device design stands.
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

- **Identity** = the `sub` of a verified Supabase Auth access token. The
  deployment contract (`loadAuthVerifier`):
  - `SUPABASE_URL` is required. The expected issuer is
    `$SUPABASE_URL/auth/v1`, and keys come from
    `$SUPABASE_URL/auth/v1/.well-known/jwks.json`.
  - Asymmetric signing keys (ES256 P-256 or RS256) are the primary path.
    A `kid` is required, the key set is cached for 10 minutes, and an unknown
    `kid` (key rotation) triggers at most one refetch per 30 s.
  - `SUPABASE_JWT_SECRET` is **optional and legacy**. When set, HS256 tokens
    are also accepted, with the same claim checks. When unset, every HS256
    token is refused, so a project that has rotated to signing keys simply
    drops the variable.
  - Every token must have `iss` equal to the expected issuer,
    `aud = authenticated`, `role = authenticated`, a valid
    `exp`/`nbf`, a UUID `sub`, and must not be an anonymous session.
  - `alg: none`, alg/key-type mismatches and HMAC tokens presented to the
    JWKS path are rejected.

  No other claim (gym, role, app_metadata) is ever read.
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
- Rate limits are DB-backed, so they are shared by all instances. They are
  digest-keyed, so no raw IPs or user ids are stored. The limits are:
  - directory search and previews, per address;
  - joins, per user and per address;
  - device calls, per user;
  - staff recoveries, per acting staff member;
  - token rotate/revoke, per acting admin;
  - an **invalid-token lockout** per address: 5 bad tokens in 15 min
    blocks even valid-token checks from that address.

  A `429` carries `Retry-After`. Only the *first* denial of a window is
  audited (`rate_limit.exceeded`), and the start of a lockout is audited
  once (`rate_limit.lockout_started`), so a flood cannot grow `audit_events`
  without bound.
- **Client address contract**: `OnboardingApiDeps.clientAddress(req)` returns
  the real client address as established by the deployment's trusted edge,
  e.g. the right-most `X-Forwarded-For` entry appended by *your* proxy. It
  defaults to the socket peer (`remoteAddress`), which is only correct without
  a proxy. If it yields nothing, the request **fails closed** with
  `500 client_address_unavailable` (reported to `onUnexpectedError`) rather
  than sharing one global bucket. A Next.js route handler must supply this
  function.
- Rotation and revocation lock the gym row (`select … for update`).
  Concurrent rotations therefore serialise deterministically: all succeed,
  and exactly one token, the last committed, stays active. No unique-index
  race can surface as a 500.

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
  trusted immediately (bootstrap right after joining). Any later device is
  `pending`. A revoked device can never be re-registered.
- **Pairing codes bind every approval to one physical device.** When the
  server registers a pending device it issues an 8-symbol code (`XXXX-XXXX`,
  unambiguous alphabet, about 39 bits, valid for 10 minutes). The code is
  returned only to the request that holds that device's secret. Only a salted
  digest is stored, in the server-only `device_pairings` table.
  - Re-registering with the same secret refreshes that device's code.
  - Five wrong attempts burn the live codes of the membership.
  - A new registration never replaces or invalidates another pending device.
    At most 3 pending devices with live codes are allowed per membership
    (`429 too_many_pending_devices`).
- **Self-service replacement**: on the *currently trusted* device (proven by
  its secret in `x-gymplus-device`) the member enters the code shown on the
  new device: `POST /api/me/devices/approve-replacement {pairing_code}`.
  - The code selects the device. There is no implicit "latest pending" choice.
  - The old device → `revoked`, the coded device → `trusted`, and every
    *other* pending device is revoked, since consent was given for exactly
    one.
  - `GET /api/me/devices` lists the member's devices (label, status, time,
    `thisDevice`) without ids.
  - **Threat closed**: someone holding only the member's session can register
    their own device, but cannot approve it without the trusted device. The
    member's approval names the member's device through its code, so an
    attacker registering just before the approval gets nothing. This is
    covered by a regression test.
- **Recovery (lost/broken phone)**: staff enter the code shown on the member's
  new phone after an in-person identity check (`device_ref` + `pairing_code` +
  `identity_verified_in_person: true`, all mandatory). The code must belong to
  that exact device.
  - Role hierarchy (mirrors W1 `can_assign_role`): staff → member/trainer;
    admin → staff/trainer/member; owner → anyone.
  - Nobody recovers their own device or a device outside their resolved gym.
  - Recoveries are rate-limited per acting staff member.
- **W1 direct insert path, reconciled.** W1's
  `device_registrations_insert_self` policy still lets a member insert a
  `pending` row through PostgREST. W2 keeps that W1 contract and its tests,
  but makes such rows **inert**:
  - They have no pairing, so neither approval path can ever trust them.
  - They don't count against the pending cap.
  - Trust is reachable only through this server module with proof of
    possession.

  Revoking the W1 grant is a candidate W5 hardening step once no client uses
  it.
- **Switch limit**: every replacement/recovery is written to the append-only
  `device_switches` ledger. Its foreign keys are `ON DELETE RESTRICT`, so a
  device, membership or approver with switch history cannot be hard-deleted
  behind the ledger, the same stance as W1 `transactions`. Personal-data
  erasure is a W5 runbook procedure. At most `device_switch_limit` switches per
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
`rate_limit.lockout_started`, `tenant.access_denied`, `device.registered`,
`device.register_denied`, `device.verify_denied`, `device.replaced`,
`device.replace_denied`, `device.recovered`, `device.recovery_denied`. None
contains a token, device secret, pairing code or digest.

## Schema (migration `20261212000000_w2_onboarding.sql`)

| Table | Client SELECT | Client writes | service_role |
| --- | --- | --- | --- |
| `gym_join_tokens` | owner/admin of the gym; **all columns except `token_hash`** | — | SELECT, INSERT, UPDATE |
| `gym_onboarding_settings` | active members of the gym | owner/admin UPDATE of `directory_listed, directory_join_enabled, house_rules, device_switch_limit, device_switch_window_days` | SELECT, INSERT, UPDATE |
| `device_switches` | own rows; owner/admin/staff of the gym | — | SELECT, INSERT (append-only trigger blocks UPDATE/DELETE for everyone; FKs restrict) |
| `device_pairings` | — (no client grants or policies) | — | SELECT, INSERT, UPDATE, DELETE |
| `private.rate_limit_counters` | — | — | only via `private.rate_limit_hit/peek` (EXECUTE to service_role) |

All new tables: RLS enabled, Supabase default privileges revoked, per-command
policies for `authenticated` only, no client DELETE grants. The W1 catalog tests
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
- **W5**: rate-limit tuning lives in `DEFAULT_RATE_LIMITS`. The runbook must
  set `clientAddress` for the real proxy topology, and drop
  `SUPABASE_JWT_SECRET` once signing keys are active. Consider revoking
  W1's direct device INSERT grant once no client uses it.

## Consequences

- W2 authorization is provable without a UI; the PWA shell is a thin client.
- API tests commit real writes, so each test file runs on its own clone of a
  template database (`tests/helpers/onboarding.ts`); W1's rolled-back tests
  keep their shared fixture database.
- Device trust is only as strong as the PWA's storage of the device secret;
  this matches the approved thin-pilot model and is documented above.
