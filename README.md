# Gymplus

Uganda-focused multi-tenant Gym OS pilot. This repository currently holds the
**W1 foundation**: identity, gym memberships and roles, tenancy with
PostgreSQL row-level security, server-authoritative entitlements,
provider-independent transaction states, device registrations and an
append-only audit trail; and **W2 onboarding**: gym join by QR token or
directory, Supabase Auth handoff, tenant theming/configuration, role-aware
onboarding, and explicit device registration, replacement and recovery; and
**W4 reception access**: server-issued single-use QR challenges, the atomic
tenant-scoped access decision, append-only access records, a minimal realtime
receptionist feed and a rotating (non-authoritative) member live pass.

- Architecture & access matrix: [docs/adr/0001-w1-foundation-stack-and-tenancy.md](docs/adr/0001-w1-foundation-stack-and-tenancy.md)
- W2 onboarding (API, join tokens, devices, contracts for W3/W4): [docs/adr/0002-w2-onboarding-join-theming-devices.md](docs/adr/0002-w2-onboarding-join-theming-devices.md)
- W4 reception access (challenge, decision, realtime feed, live pass): [docs/adr/0003-w4-reception-access.md](docs/adr/0003-w4-reception-access.md)
- openGym / AGPL / exercise-media boundary: [docs/licensing/OPENGYM_BOUNDARY.md](docs/licensing/OPENGYM_BOUNDARY.md)
- Third-party attribution: [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md)
- P1 sales lead pipeline (separate `sales` schema, human-reviewed, no outreach):
  [docs/leads/P1_LEAD_PIPELINE.md](docs/leads/P1_LEAD_PIPELINE.md). **P1 is a non-blocking
  internal track: the thin member pilot and W2–W5 do not depend on it.**

## Layout

```
supabase/migrations/   SQL schema, RLS policies, triggers (Supabase-compatible)
supabase/seed/         reproducible two-gym fixture (+ W2 onboarding settings/themes)
supabase/tests/        plain-Postgres shim for Supabase roles/auth (tests only)
src/domain/            client-safe contracts (states, redaction, media inventory)
src/domain/leads/      P1: Places allow-list, normalization, Uganda phones, scoring, review states
src/server/            server-only code (secrets, caller context, tenant scope, audit)
src/server/onboarding/ W2 API: auth handoff, join tokens, directory, home, devices
src/server/access/     W4 API: reception desks/challenges, check-in, receptionist feed, live pass
src/server/leads/      P1: Places API adapter, ingestion pipeline, review/opt-out/retention
tests/db/              RLS / tenancy / state / audit tests against PostgreSQL 16
tests/api/             W2/W4 API flows against a per-file clone of the fixture database
tests/unit/            pure unit tests and repository boundary checks
```

## Commands

Requires Node ≥ 22.18 and either Docker or a PostgreSQL ≥ 15 server.

```sh
npm ci
npm run lint     # eslint + tsc --noEmit
npm test         # fresh DB (docker postgres:16-alpine, or $DATABASE_URL) + all tests
npm run db:reset # apply shim + migrations + seed only, print the connection URL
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
