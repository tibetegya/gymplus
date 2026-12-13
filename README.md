# Gymplus

Uganda-focused multi-tenant Gym OS pilot. This repository currently holds the
**W1 foundation**: identity, gym memberships and roles, tenancy with
PostgreSQL row-level security, server-authoritative entitlements,
provider-independent transaction states, device registrations and an
append-only audit trail; and **W2 onboarding**: gym join by QR token or
directory, Supabase Auth handoff, tenant theming/configuration, role-aware
onboarding, and explicit device registration, replacement and recovery; and
**W3 workouts**: the pinned openGym exercise catalogue over a REST adapter,
a commercially safe media boundary (approved media or placeholder), and
offline-first workout logging with an idempotent outbox and server
reconciliation.

- Architecture & access matrix: [docs/adr/0001-w1-foundation-stack-and-tenancy.md](docs/adr/0001-w1-foundation-stack-and-tenancy.md)
- W2 onboarding (API, join tokens, devices, contracts for W3/W4): [docs/adr/0002-w2-onboarding-join-theming-devices.md](docs/adr/0002-w2-onboarding-join-theming-devices.md)
- W3 workouts (openGym adapter, media boundary, outbox, sync API, UX states): [docs/adr/0003-w3-workouts-media-offline-sync.md](docs/adr/0003-w3-workouts-media-offline-sync.md)
- openGym / AGPL / exercise-media boundary: [docs/licensing/OPENGYM_BOUNDARY.md](docs/licensing/OPENGYM_BOUNDARY.md)
- Third-party attribution: [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md)
- P1 sales lead pipeline (separate `sales` schema, human-reviewed, no outreach):
  [docs/leads/P1_LEAD_PIPELINE.md](docs/leads/P1_LEAD_PIPELINE.md). **P1 is a non-blocking
  internal track: the thin member pilot and W2–W5 do not depend on it.**
- W4 reception access (server-issued single-use QR challenges, atomic tenant-scoped decision,
  append-only access records, minimal realtime receptionist feed, non-authoritative live pass):
  [docs/adr/0004-w4-reception-access.md](docs/adr/0004-w4-reception-access.md)
- W5 pilot hardening (route-complete cross-tenant matrix, two-gym journey, concurrency fixes,
  redacted structured observability and pilot metrics, retention purge, member erasure,
  deterministic rehearsal seed, migration and backup/restore verification):
  [docs/adr/0005-w5-pilot-hardening.md](docs/adr/0005-w5-pilot-hardening.md)
- **Release gate** (every Phase 1 acceptance criterion → tests + manual checks):
  [docs/release/PHASE1_RELEASE_GATE.md](docs/release/PHASE1_RELEASE_GATE.md).
  **Pilot go-live: BLOCKED** until every manual check (M-*) is executed and signed off on the real Supabase project
- Runbooks: [receptionist pilot](docs/runbooks/RECEPTIONIST_PILOT_RUNBOOK.md),
  [operations](docs/runbooks/OPERATIONS.md) (setup, configuration, observability, backup/restore,
  retention and erasure, support, incidents, openGym/AGPL/media release checklist)

> **Phase 1 PWA shell and HTTP entrypoint.** `npm start` serves every API, the reception SSE
> stream and a thin, build-free PWA (member app + reception tablet screens, `src/web/`): Supabase
> one-time-code sign-in, QR/directory join, gym theming, device registration and approval, live
> pass, offline workout logging (IndexedDB outbox flushed on `online`, app start, a timer and
> sign-in; service-worker shell), QR check-in, the live reception feed, staff device recovery and
> the join QR. It has **not** been run against the real Supabase project yet: all M-* checks in the
> release gate are pending. Run it locally with `npm run dev`; deploy it per
> [OPERATIONS.md §12](docs/runbooks/OPERATIONS.md#12-running-the-app-pwa-and-http-entrypoint).

## Layout

```
supabase/migrations/   SQL schema, RLS policies, triggers (Supabase-compatible)
supabase/seed/         reproducible two-gym fixture (+ W2 onboarding settings/themes)
supabase/tests/        plain-Postgres shim for Supabase roles/auth (tests only)
src/domain/            client-safe contracts (states, redaction, media inventory)
src/domain/leads/      P1: Places allow-list, normalization, Uganda phones, scoring, review states
src/server/            server-only code (secrets, caller context, tenant scope, audit)
src/server/http.ts, main.ts   HTTP entrypoint: APIs + SSE + PWA files; `npm start`
src/web/               PWA shell (member app + reception tablet), served type-stripped, no build step
src/server/onboarding/ W2 API: auth handoff, join tokens, directory, home, devices
src/domain/workouts.ts, workout-outbox.ts, exercise-*.ts   W3 client-safe contracts + offline outbox
src/server/workouts/   W3 API: openGym catalogue adapter, workout sync/reconciliation
src/server/leads/      P1: Places API adapter, ingestion pipeline, review/opt-out/retention
src/server/access/     W4 API: reception desks/challenges, check-in, receptionist feed, live pass
src/server/observability.ts, ops.ts   W5 structured events/metrics/diagnostics; metrics, purge, erasure
supabase/pilot/        W5 deterministic two-gym REHEARSAL seed (never production)
scripts/               test runner, db:verify (migrations + backup/restore), ops CLI, P1 purge
docs/runbooks/, docs/release/   W5 runbooks and the Phase 1 release gate
tests/db/              RLS / tenancy / state / audit tests against PostgreSQL 16
tests/api/             W2/W3 API flows against a per-file clone of the fixture database
tests/unit/            pure unit tests and repository boundary checks
tests/browser/         headless-Chrome smoke of the PWA against the real HTTP app (skipped without Chrome)
```

## Commands

Requires Node ≥ 22.18 and either Docker or a PostgreSQL ≥ 15 server.

```sh
npm ci
npm run lint     # eslint + tsc --noEmit
npm test         # fresh DB (docker postgres:16-alpine, or $DATABASE_URL) + all tests
                 # (browser smoke needs Chrome/Chromium: CHROME_PATH or google-chrome/chromium on PATH)
npm run dev      # LOCAL ONLY: rehearsal DB + the app on http://127.0.0.1:8080, prints sign-in links
npm start        # production entrypoint; env in docs/runbooks/OPERATIONS.md §2 and §12
npm run db:reset # apply shim + migrations + seed only, print the connection URL
npm run db:reset -- --rehearsal   # ...plus the W5 rehearsal gyms
npm run db:verify                 # migration ordering + pg_dump/pg_restore round trip (also in CI)
OPS_DATABASE_URL=... npm run ops -- metrics --gym <slug> | purge
OPS_DATABASE_URL=... OPS_ERASURE_LEDGER=... npm run ops -- erase --user <uuid> --ref <ticket> --confirm
OPS_DATABASE_URL=... OPS_ERASURE_LEDGER=... npm run ops -- erasures replay --confirm | erasures verify   # after any restore
```

## Secrets

The onboarding API verifies Supabase access tokens against the project JWKS
(`SUPABASE_URL`, issuer `$SUPABASE_URL/auth/v1`). The optional legacy
`SUPABASE_JWT_SECRET` (HS256) is server-only and loaded only in
`src/server/onboarding/auth.ts`.

The W4 live pass needs `GYMPLUS_PASS_KEY` (≥ 32 random characters, server-only,
loaded only in `src/server/access/config.ts`). It only makes the displayed pass
code unpredictable; it is never an access credential.

`SUPABASE_SERVICE_ROLE_KEY` bypasses RLS and is **server-only**: it is read only
in `src/server/env.ts`, wrapped so it never prints, and lint/tests fail if any
other code reads it or if a `NEXT_PUBLIC_*` variable carries a secret.
