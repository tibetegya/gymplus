# ADR 0001 — W1 foundation: stack, layout and tenancy model

- Status: accepted (W1, issue #4)
- Date: 2026-12-11

## Context

The repository started README-only. The approved PRD fixes the platform:
Next.js PWA, self-hosted Supabase (PostgreSQL + Auth + Realtime), openGym as a
separate AGPL module. W1 must deliver the identity/tenancy/RLS/entitlement/
audit foundation that W2 (onboarding), W3 (openGym + sync), W4 (reception
check-in) and W5 (hardening) build on — without building those units.

## Decision

> Platform superseded by [ADR 0006](0006-supabase-to-neon-migration.md) (Neon; Supabase
> wording below is historical). Tenancy, RLS and the request roles are unchanged.

1. **Database-first, Supabase-native layout.**
   - `db/migrations/` — plain SQL migrations, applied in filename order
     (applied with `psql`/`neon:smoke` since ADR 0006).
   - `db/seed/two_gyms.sql` — reproducible two-tenant fixture with fixed
     UUIDs and dates relative to `current_date`.
   - `db/tests/test_shim.sql` — test-only stand-in for Supabase's
     `anon` / `authenticated` / `service_role` roles, `auth.users` and
     `auth.uid()` / `auth.role()` / `auth.jwt()` (same `request.jwt.claims`
     GUC). Since ADR 0006 it also stands in for Neon Auth's `neon_auth` tables.
     It is never applied to a real database.
2. **Postgres RLS is the enforcement point.** Application code never filters
   by a client-supplied `gym_id` to enforce isolation; it only selects among the
   tenants that `gym_memberships` already grants (`src/server/tenant-scope.ts`).
3. **Minimal TypeScript, no framework yet.** `src/domain` holds client-safe
   contracts (state vocabularies, redaction, media inventory); `src/server`
   holds server-only code (env/secret loading, caller context, audit writer,
   tenant resolution). Node ≥ 22.18 runs `.ts` directly (type stripping), so
   there is no build step. The Next.js app is added by W2, which imports these
   modules unchanged.
4. **Tests run against real PostgreSQL 16.** `npm test` provisions a disposable
   `postgres:16-alpine` container (or uses `DATABASE_URL`), applies shim +
   migrations + seed to a fresh database and runs `node --test`. Every DB test
   executes as `anon` / `authenticated` / `service_role` with JWT claims inside a
   rolled-back transaction, exactly as PostgREST would. CI uses a Postgres
   service container.

## Tenancy and authorization model

- Tenant = `gyms`. Tenant-bearing tables carry `gym_id` and reference their
  membership through a composite FK `(gym_id, membership_id) → gym_memberships
  (gym_id, id)`, so a row cannot pair one gym with another gym's member.
- `gym_memberships (gym_id, user_id, role, status, starts_on, ends_on)` is the
  single source of tenant scope. Only `active`, in-window memberships grant
  access. One membership per user per gym; role is per gym.
- `gym_id`, `membership_id` and `user_id` are immutable after insert (trigger),
  even for the service role.
- Policy helpers are `SECURITY DEFINER` functions in a non-exposed `private`
  schema with `search_path = ''`; they only answer questions about
  `auth.uid()`.

### Access matrix (authenticated clients)

| Table | SELECT (USING) | INSERT (WITH CHECK) | UPDATE (USING + WITH CHECK) | DELETE |
| --- | --- | --- | --- | --- |
| gyms | active member of the gym | — (service only) | owner/admin; columns `name, neighborhood, theme_config` | — |
| profiles | self, or owner/admin/staff of a gym where the person has an **accepted** membership (not `invited`) | self | self; `full_name, phone_e164` | — |
| gym_memberships | own rows; owner/admin/staff of the gym | — (server-only: invitation / join flow) | owner/admin, on **accepted** rows of other people only (never `invited` rows, never own row); only owners may grant or touch owner/admin; `role, status, ends_on` | — |
| subscriptions | own; owner/admin/staff | — (server-authoritative) | — | — |
| transactions | own; owner/admin/staff | owner/admin/staff record **pending cash** attributed to themselves, no provider fields | — (settlement is server-side) | — |
| device_registrations | own; owner/admin/staff | member registers a `pending` device on an own active membership | — (trust/revoke server-side) | — |
| audit_events | owner/admin of the gym | — (triggers + `record_audit_event` RPC, service only) | — (append-only) | — |

### Membership lifecycle and who may activate an invitation

1. **Create** — only the server (service role) inserts `gym_memberships`, after
   validating a join token / directory join / staff invitation (W2). No client
   role has INSERT, so an admin cannot enrol an arbitrary user UUID.
2. **Accept / decline** — only the invitee, via
   `public.respond_to_gym_invitation(membership_id, accept)` (SECURITY DEFINER,
   `authenticated` only). It moves the caller's *own* `invited` row to `active`
   or `ended` and cannot change role or gym. The server (service role) may also
   activate after its own validated flow (e.g. W2 QR join where the member is
   the authenticated caller).
3. **Manage** — owners/admins may change role/status of *accepted* memberships
   of other people in their gym (`active ↔ suspended`, `→ ended`), subject to
   the role rule above. They cannot see or modify `invited` rows' profiles, and
   cannot activate an invitation on the invitee's behalf.
4. Until acceptance an invitation grants the invitee no access and exposes
   nothing about them (profile) to the gym's staff.

`anon` has no privileges on any table. `service_role` (server-only key) has
DML on everything except `audit_events` (SELECT/INSERT only).

**Deployment requirement (Supabase default privileges).** Supabase grants
`ALL` on new `public` tables/functions to `anon`, `authenticated` and
`service_role` by default. Every migration that creates a table or function in
`public` must therefore `REVOKE ALL … FROM public, anon, authenticated,
service_role` and then grant back exactly what its policies need — as the W1
migration does. The test shim reproduces those default privileges, and
`tests/db/rls-policies.test.ts` asserts the resulting grants (no anon access,
no service-role TRUNCATE/TRIGGER/REFERENCES, audit SELECT/INSERT only, public
function EXECUTE limited to intended roles), so a later migration that forgets
the revoke fails CI.

### State machines (enforced by triggers for every caller, mirrored in `src/domain/states.ts`)

- membership: `invited → active | ended`, `active → suspended | ended`, `suspended → active | ended`; `ended` terminal.
- entitlement: `pending → active | cancelled`; `active → grace | expired | suspended | cancelled`; `grace → active | expired | cancelled`; `suspended → active | expired | cancelled`; `expired → active | cancelled`; `cancelled` terminal. `active`/`grace` require a date window; at most one live entitlement per membership.
- transaction: `pending → paid | failed | void`; `paid → refunded`; `failed`, `refunded`, `void` terminal.
- device: `pending → trusted | revoked`; `trusted → revoked`; `revoked` terminal.

### Audit

Triggers write an `audit_events` row for every insert/update on gyms,
memberships, subscriptions, transactions and devices with `actor_type`
(user/service/system), `actor_user_id`, `actor_role`, `gym_id`, `action`
(`entity.created|updated|status_changed|role_changed`),
`target_table/target_id`, `result`, server-assigned `occurred_at`, and metadata
limited to changed column names and status/role from→to. No row snapshots, no
PII values. Decisions that write no row (e.g. a denied cross-tenant request)
are recorded by the server via `recordAuditEvent` → `public.record_audit_event`
(service role only). For user actors, `actor_role` is the actor's role from a *live* (active,
in-window) membership in that gym, otherwise `non_member` (outsider, ex-member,
invitee) — never the role of the server credential that wrote the row.
Service-role and migration/seed writes use `actor_type` `service` / `system`.
Metadata/reason are redacted in TypeScript and again in SQL
(`private.redact_jsonb`): sensitive keys, JWTs and bearer/basic credentials.
The table rejects UPDATE/DELETE/TRUNCATE for everyone, including its owner.

## Contracts left for later units

- **W2**: membership creation (self-join, staff invitation) goes through a
  server endpoint (service role) after join-token / invitation validation;
  acceptance uses `respond_to_gym_invitation` (or server activation when the
  joining member is the authenticated caller) — admins never activate
  invitations; device trust uses
  `device_registrations.status` transitions; theming reads `gyms.theme_config`
  under the member's RLS.
- **W3**: workout tables must carry `gym_id` + composite FK to the membership
  and follow the same policy pattern; media must pass `validateMediaInventory`.
- **W4**: access decisions call `private.has_active_entitlement(membership_id)`
  (service role) and record outcomes with `recordAuditEvent`.
- **Payments (later phase)**: provider adapters map provider states onto
  `transaction_status` and settle via the service role; `(provider,
  provider_ref)` is unique for idempotency.

## Consequences

- Isolation is provable with SQL-level tests independent of any UI.
- Running tests needs Docker or a reachable PostgreSQL ≥ 15.
- Supabase-managed pieces (GoTrue, PostgREST) are not exercised by W1 tests;
  the shim reproduces the role/claims contract they rely on.
