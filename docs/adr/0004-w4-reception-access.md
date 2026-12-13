# ADR 0004 — W4: reception QR challenge, access decision and live pass

- Status: proposed (W4, issue #1). Numbered 0004 because W3 owns ADR 0003.
- Date: 2026-12-11
- Realtime transport superseded by [ADR 0006](0006-supabase-to-neon-migration.md) (LISTEN/NOTIFY + SSE on Neon); the access decision stands.
- Builds on: [ADR 0001](0001-w1-foundation-stack-and-tenancy.md) (memberships, entitlements, RLS, audit) and
  [ADR 0002](0002-w2-onboarding-join-theming-devices.md) (auth verifier, tenant selector, trusted devices).
  No W1/W2 table, policy, grant or function is changed.

## Context

The thin pilot admits members at a staffed reception desk. Entry must be
decided by the server from facts the member cannot forge (membership,
entitlement, trusted device) and must be resistant to screenshots, replays and
duplicate taps, while the receptionist sees just enough to act. Payments,
payment webhooks, WhatsApp, hardware gates and HealthKit are out of scope.

## Decision

### 1. Flow

```
tablet (staff, trusted W2 device)          server / Postgres                  member PWA (trusted W2 device)
POST /api/reception/challenges {desk_ref} ─► issue nonce (256 bit), TTL 30 s,
                                              store SHA-256 digest only,
◄── { challenge: gpc_…, qr_url, expires_at }  retire older live QR of the desk
shows QR (rotates ≤ every TTL and after
each decision event)                                                            scans QR
                                            ◄── POST /api/access/check-in { challenge, idempotency_key }
                                                 + Bearer token + x-gymplus-device
                                              private.access_check_in(): ONE transaction
                                                lock challenge → consume → decide →
                                                access_decisions + reception_events + audit_events
receives event (Realtime / SSE) ◄────────────                                ──► { decision, reason, nextAction, message }
```

- **The static gate is identification only.** A desk (`reception_desks`) names
  where a QR is shown. Anything that is not a live server challenge — a printed
  desk label, a desk id, the member's live-pass code, a screenshot of an old
  QR — is rejected as `invalid_challenge`, `challenge_expired` or
  `challenge_used`.
- **Nonce-bound, single-use, TTL-limited.** `gpc_` + 256 random bits; only
  `sha256` is stored; TTL default 30 s, configurable 5–120 s and capped by a
  table CHECK. Consumption is a conditional update under `FOR UPDATE`, and
  `access_decisions.challenge_id` is `UNIQUE`, so two concurrent scans can
  never both produce a decision. Issuing a new QR for a desk expires every
  older live QR of that desk (one acceptable QR per desk at a time). A
  consumed challenge cannot be reset and an expiry cannot be extended
  (trigger, enforced even for the table owner).
- **Lock order.** A check-in holds the challenge row `FOR UPDATE` and then
  takes `FOR KEY SHARE` on the desk through the decision and event foreign
  keys. Rotation locks the desk `FOR NO KEY UPDATE` (never `FOR UPDATE`) and
  then retires the desk's live challenge. `NO KEY UPDATE` still serialises
  issuers on a desk but is compatible with `KEY SHARE`, so a scan racing a
  rotation cannot form a lock cycle (no `40P01`, no tablet 500). Whichever
  side wins, the outcome is valid: either the scan is decided, or the
  rotation retired the QR first and the member gets `challenge_expired` →
  `rescan`. `tests/api/access-security.test.ts` pins both the deterministic
  interleaving and a 40-round race.
- **Bound to the authenticated member and device.** Identity is the verified
  Supabase `sub` (W2 verifier); the device is the W2 device secret digest.
  The tenant is **named by the challenge**; the member's W2 selector header is
  optional and, when present, must be the same gym (else `tenant_mismatch`).
- **Idempotent.** Each scan carries a client `idempotency_key`
  (`unique (user_id, idempotency_key)`). A retry of the same scan returns the
  stored decision with `replayed: true` and writes nothing; the same key on a
  different challenge is `idempotency_key_reused` (409).

### 2. The decision

`private.access_check_in()` (SECURITY DEFINER, executable by `service_role`
only) evaluates in order and stops at the first denial:

| Check | Denial reason | Next action |
| --- | --- | --- |
| member has a membership in the challenge's gym, selector matches | `tenant_mismatch` | `use_own_gym` |
| membership active and in its date window | `membership_inactive` | `see_reception` |
| role is `member` (staff/trainer access is not a member pass) | `role_not_eligible` | `see_reception` |
| presented device is the membership's trusted device (same semantics as W2 `deviceTrustState`) | `no_device_presented`, `device_not_registered`, `device_pending_approval`, `device_revoked`, `device_mismatch` | `register_device` / `approve_device` |
| W1 `private.has_active_entitlement(membership_id)` | `entitlement_expired` (any lapsed/expired plan) or `no_entitlement` | `renew_at_reception` |

Challenge problems (`invalid_challenge` 400, `challenge_expired` 410,
`challenge_used` 409, `idempotency_key_reused` 409) write **no** decision and
**no** tablet event; they are audited (`access.check_in`, denied) and count
toward a per-member lockout. Recorded decisions return 200 (granted) or 403
(`access_denied`) with `reason`, `nextAction` and member copy
(`ACCESS_MEMBER_COPY`). Device rows are read `FOR SHARE` inside the decision,
so a concurrent W2 revocation cannot interleave.

### 3. Audit and append-only records

- `access_decisions`: one row per consumed challenge (granted or denied).
  UPDATE/DELETE/TRUNCATE are rejected by trigger; clients have no write grant.
  Members read their own rows, owners/admins their gym's; `user_id` and
  `idempotency_key` are not client-readable columns.
- `audit_events`: `access.check_in` (success/denied) in the same transaction
  as the decision, with actor = member; `access.reception_denied` for tablet
  role/device/desk violations; `rate_limit.*` as in W2. Challenge issuance is
  not audited per QR (a tablet rotates every ~20 s); the challenge row itself
  records issuer and time.

### 4. Receptionist realtime event (minimum display data)

`reception_events` holds exactly: `id`, `desk_id`, `decision`, `reason`,
`member_display_name` (first name + last initial, `Grace A.`),
`entitlement_expires_on` (renewal help: latest end date among `active`,
`grace` and `expired` plans; cancelled, suspended and pending plans never
count), `occurred_at`. No user or
membership id, phone, email, full name or device data. For `tenant_mismatch`
the name and date are null: a desk learns nothing about another gym's member.
RLS: owner/admin/staff of that gym only; column grants match the list above.

Transports, same payload (`ReceptionEvent`):

- **Supabase Realtime** (production): the table is in the
  `supabase_realtime` publication; the tablet subscribes to
  `postgres_changes` INSERT on `public.reception_events` (filter
  `desk_id=eq.<ref>`). Realtime re-evaluates the subscriber's RLS and column
  privileges per row.
- **Self-hosted** (`createReceptionFeed` + `streamHandler` SSE): the insert
  trigger `pg_notify`s ids only; the server re-reads each event **under the
  subscriber's own RLS** before delivering it. The tablet authorization
  (staff role **and** trusted W2 device) is re-run before every event, every
  30 s on an idle stream, and a stream lives at most 1 h; on failure the
  stream sends `event: revoked` and closes. This is the device-bound
  transport.
- Supabase Realtime evaluates RLS and column grants per row, so a removed
  staff role stops delivery immediately, but it cannot see the W2 device
  secret. A tablet whose device is revoked keeps its Realtime channel until
  its next authorized API call fails (challenge issuance, every ~20 s, is
  denied immediately, so the desk stops producing QRs). Deployments that need
  device-bound delivery use the SSE transport.
- `GET /api/reception/events?desk_ref&since` is the catch-up read after a
  reconnect.

### 5. Live pass (usability signal only)

`GET /api/me/pass` returns gym branding, the minimised name, readiness
(`ready` / `action_needed` + `nextAction`), entitlement and device state, and a
6-symbol code that rotates every 15 s (HMAC of membership + window under the
server-only `GYMPLUS_PASS_KEY`), with the window bounds and server time so the
PWA can animate/refresh. It always says `authorizesEntry: false`.

**Date rule.** Entitlement dates are judged on the **database's
`current_date`** in both the decision and the pass (returned as
`entitlement.evaluatedOn`); a plan is live through its `expires_on` day
inclusive. The app server's clock only drives the code window, so the pass
and the desk cannot disagree around midnight. Supabase databases run in UTC,
so the day boundary is midnight UTC (03:00 in Kampala) unless the database
time zone is changed. No endpoint
accepts the pass code; tests prove a pass code at check-in is
`invalid_challenge` and creates no decision.

### 6. API and limits

| Route | Who | Limit (default) |
| --- | --- | --- |
| `GET/POST /api/reception/desks` | staff+ on trusted device (POST: owner/admin) | — |
| `POST /api/reception/challenges` | staff+ on trusted device | 240 / 10 min per user |
| `GET /api/reception/events`, SSE stream | staff+ on trusted device | — |
| `POST /api/access/check-in` | member on trusted device | 12 / min per user, 300 / min per address; 10 rejected challenges / 10 min lock the member out |
| `GET /api/me/pass` | member | 60 / 10 min per user |

W4 routes live in `createAccessApi()` (`src/server/access/`) and are mounted
next to W2 with `mountApis(onboardingApi, accessApi)`; W4 rate-limit rules use
W2's `private.rate_limit_hit` but live in `src/server/access/rate-limit.ts`, so
W2's rule table is untouched.

## Consequences and limits

- Presence assurance is "saw the tablet QR in the last ≤30 s" plus a human
  receptionist who sees the name on each event. A member could relay a live QR
  to a remote accomplice in real time; that accomplice still needs the
  member's own session and trusted device, and the desk sees the member's
  name. Hardware gates (esp32 relay) are out of scope.
- Device trust remains a bearer device secret (W2). Upgrading
  `device_key_hash` to a public-key digest with a signed challenge is the
  natural next step and fits this flow (sign the `gpc_` nonce).
- Staff/trainer entry is deliberately not modelled (`role_not_eligible`).
- Deployment needs `GYMPLUS_PASS_KEY` (≥ 32 random chars, server-only) and the
  realtime publication (present on Supabase).
