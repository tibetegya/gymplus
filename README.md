# Gymplus

Uganda-focused multi-tenant Gym OS pilot. This repository currently holds the
**W1 foundation**: identity, gym memberships and roles, tenancy with
PostgreSQL row-level security, server-authoritative entitlements,
provider-independent transaction states, device registrations and an
append-only audit trail.

- Architecture & access matrix: [docs/adr/0001-w1-foundation-stack-and-tenancy.md](docs/adr/0001-w1-foundation-stack-and-tenancy.md)
- openGym / AGPL / exercise-media boundary: [docs/licensing/OPENGYM_BOUNDARY.md](docs/licensing/OPENGYM_BOUNDARY.md)
- Third-party attribution: [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md)

## Layout

```
supabase/migrations/   SQL schema, RLS policies, triggers (Supabase-compatible)
supabase/seed/         reproducible two-gym fixture
supabase/tests/        plain-Postgres shim for Supabase roles/auth (tests only)
src/domain/            client-safe contracts (states, redaction, media inventory)
src/server/            server-only code (secrets, caller context, tenant scope, audit)
tests/db/              RLS / tenancy / state / audit tests against PostgreSQL 16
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

`SUPABASE_SERVICE_ROLE_KEY` bypasses RLS and is **server-only**: it is read only
in `src/server/env.ts`, wrapped so it never prints, and lint/tests fail if any
other code reads it or if a `NEXT_PUBLIC_*` variable carries a secret.
