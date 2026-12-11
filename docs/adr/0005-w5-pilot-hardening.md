# ADR 0005: W5 pilot hardening, observability, retention and release gate

- Status: proposed (W5, issue #3)
- Date: 2026-12-11
- Builds on: ADRs [0001](0001-w1-foundation-stack-and-tenancy.md), [0002](0002-w2-onboarding-join-theming-devices.md),
  [0003](0003-w3-workouts-media-offline-sync.md) and [0004](0004-w4-reception-access.md).
- Runbooks: [receptionist pilot runbook](../runbooks/RECEPTIONIST_PILOT_RUNBOOK.md),
  [operations runbook](../runbooks/OPERATIONS.md). Release gate: [PHASE1_RELEASE_GATE.md](../release/PHASE1_RELEASE_GATE.md).

## Context

W1–W4 delivered the server-authoritative pilot. Each unit has its own tests,
but nothing yet proved the units together, measured the pilot or covered
operations: backup and restore, retention, erasure, incidents. W5 is the
release gate for the one-gym Kampala member pilot. Payments, WhatsApp,
hardware gates, HealthKit/Apple Fitness, multi-branch analytics and any UI are
out of scope.

**What exists on `main` today.** There is no UI and no HTTP start script.
`package.json` has `lint`, `test`, `db:reset`, `db:verify`, `ops` and
`leads:purge`, and nothing that serves the APIs. The APIs are
framework-agnostic handlers (`createOnboardingApi`, `createWorkoutApi`,
`createAccessApi`). Tests run them in-process and over a test-local
`node:http` server. W5 does **not** add an entrypoint. So a browser pilot is
**not runnable** from this repository yet. The release gate makes this an
explicit blocker for the live pilot, not for this PR.

## Decisions

### 1. Integrated regression coverage

- `tests/api/w5-member-journey.test.ts` runs the whole member journey on both
  fixture gyms **concurrently**, through all three APIs mounted together
  behind the W5 instrumentation (`tests/helpers/pilot.ts`). The journey is:
  QR join, themed home, trusted device, catalogue, offline workout, reconnect
  (exactly once, duplicate retry shown as synced), reception QR, check-in,
  feed, live pass, then metrics.
- `tests/api/w5-cross-tenant-matrix.test.ts` is a route-complete matrix over
  all **24** routes:
  - the 23 request/response routes on the instrumented API handler;
  - the W4 reception SSE stream, `GET /api/reception/stream`, probed over
    real HTTP on its node:http handler behind `instrumentStream`.

  The route list is **read from the source**: method + path literals in any
  quote style. Every file that handles node:http requests must declare its
  route that way (the stream's is the exported `RECEPTION_STREAM_ROUTE`). A
  new route without matrix rows therefore fails CI. For every route it tries:
  - no token, a forged token and Basic auth;
  - an outsider, the other gym's member, admin and owner, an ended member,
    and a non-existent gym;
  - body smuggling of `gym_id`, `membership_id`, `user_id` and `role`;
  - each staff/admin route from the role below;
  - tablet routes without the caller's own trusted device.

  Every response (200+ probes) is scanned for gym A markers and internal
  errors. Every response must be `no-store` and carry an `x-request-id`.
  The stream also has its own test. A gym B tablet streams with
  `desk_ref=<gym A desk>` while gym A admits a member. The gym B tablet gets
  no event and no gym A data, and gym A's own tablet (the control) gets the
  event.

  The matrix found two stream gaps, now fixed:
  - The stream answered every refusal (including `not_a_member_of_requested_gym`,
    and internal errors) as a generic `403 forbidden`. It now uses the same
    error contract as the request routes, and an unexpected failure is a
    reported 500.
  - It served any path it was mounted under. It now serves only its declared
    route.
- `tests/api/w5-concurrency.test.ts` covers four races: double-tapped joins,
  parallel first-device registration, a double-tapped scan, and two members
  racing for one QR. It also covers erasure racing live access, and erasure
  racing a new join to another gym (both lock orders deterministically, plus
  a 20-round race).
- `tests/db/w5-hardening.test.ts` pins the **catalog-wide** privilege
  boundary:
  - anon can execute no function in `public`, `private` or `sales`;
  - authenticated can execute exactly the six RLS helpers plus
    `respond_to_gym_invitation`;
  - RLS is enabled on every table in those schemas;
  - no client role has DELETE or TRUNCATE.

### 2. Hardening fixes

- **Join race (real bug, fixed).** Concurrent `POST /api/join` calls by a
  person who already has a profile both missed the `FOR UPDATE` row and
  raced into `ON CONFLICT DO NOTHING`. The loser answered
  `409 join_conflict_retry` for a double tap. `joinGym` now re-reads the
  committed row and answers `already_member`. The race is timing-dependent,
  so the regression test fails intermittently on the old code, not every
  run. It failed 16 of 20 runs in our measurement and 5 of 10 in review, with
  statuses like `200…,201,409,409,409`. It passed 20 of 20 on the new code.
- **Unbounded short-lived state.** A tablet issues a QR every ~20 s, which is
  about 4,300 challenge rows per desk per day. Rate-limit windows and expired
  pairing codes also accumulated (the rate-limit table only had a 1% random
  cleanup). `private.purge_operational_state()` deletes:
  - unconsumed challenges that expired more than a day ago;
  - expired pairing codes;
  - rate-limit windows older than a day.

  It never deletes ledgers or consumed challenges. Run it with
  `npm run ops -- purge`.
- **Migration rules are now enforced statically**
  (`scripts/lib/migrations.ts`, `tests/unit/migrations.test.ts`):
  - names are `<14-digit timestamp>_<snake>.sql`, unique, strictly ordered
    and valid dates;
  - every new table has RLS enabled and a Supabase default-privilege revoke;
  - every `SECURITY DEFINER` function has an explicit EXECUTE revoke;
  - no `DROP TABLE`, `DROP SCHEMA`, `TRUNCATE` or `DROP COLUMN` statements.
- **Kept on purpose:** W1's `device_registrations_insert_self` policy. W2
  made such rows inert (no pairing, never approvable, not counted). Revoking
  it changes the W1 contract and its tests while no client uses it either
  way. It stays listed as a post-pilot item for when the PWA lands.

### 3. Observability (`src/server/observability.ts`)

- **One JSON line per event.** Each event type has a fixed field allowlist,
  and any other field is dropped. Values must be primitives. Strings are
  scrubbed (UUIDs, emails, phone numbers, JWTs, bearer credentials,
  `gpj_`/`gpc_`/`wk1_` values, long base64url secrets) and truncated.
- **Routes are recorded as the matched template.** Unmatched paths are
  recorded as `unmatched`, so scanners cannot create metric labels. Headers,
  query strings and request bodies are never read, with one exception: the
  join `via` enum.
- **`instrumentApi(api, obs)`** wraps the mounted API.
  - It adds `x-request-id` to every response, and `request_id` to 500 bodies.
  - It emits `http.request` plus domain events: `onboarding.join`,
    `device.register`, `device.verify`, `device.switch`,
    `access.challenge_issued`, `access.check_in` and `workout.sync`.
  - It keeps Prometheus counters and histograms. `renderPrometheus()` is for
    an internal-only endpoint.
- **`obs.unexpectedError(surface)`** is passed as each API's
  `onUnexpectedError`. It logs `diagnose(error)` with the request id of the
  failing request (AsyncLocalStorage). It logs the error class, SQLSTATE,
  constraint name, a scrubbed message and the first `src/` stack frame. It
  **never** logs pg `detail` (which carries row values), parameters or the
  full stack.
- **Pilot success measures** are split by source, so neither duplicates the
  other's PII risk. Database facts come from `private.pilot_metrics(gym,
  from, to)`, which returns aggregates only:
  - onboarding completion (joined → trusted device → first check-in);
  - valid and denied check-ins by reason;
  - QR-to-decision latency (p50/p90);
  - receptionist seconds per check-in (gap between consecutive decisions at a
    desk while a queue lasts, i.e. gap under 5 min);
  - workout events stored, conflicts and sync denials;
  - device replacements and recoveries.

  Runtime-only signals come from the counters: the workout sync
  **duplicate rate** and **failure rate**, HTTP latency and 5xx counts.
  Duplicates are never stored, so they cannot come from SQL.

### 4. Retention and erasure

`private.erase_member_personal_data(user, ticket_ref)` is service-role only
and runs as one transaction. It:

- clears `profiles.full_name` and `phone_e164`;
- ends every membership, so access stops immediately (also proven against
  live access);
- cancels live plans, revokes devices, clears device labels and deletes
  pairing codes;
- blanks `reception_events.member_display_name`;
- writes one `privacy.member_erased` audit row per gym, with only the ticket
  reference.

The ticket reference format is enforced, so a name or phone cannot be
recorded. The pseudonymous ids in the append-only ledgers (audit, access
decisions, workouts, device switches, transactions) stay, because the ledgers
are FK-restricted evidence. The Supabase Auth identity (email/phone) is
removed with the Auth admin API (runbook step). Allowing the blanking needed
one change to W4: the `reception_events` append-only trigger is now
`private.guard_reception_event_change()`. It still rejects every UPDATE and
DELETE for every role, including the owner. The only exception is an update
that sets `member_display_name` to NULL, changes nothing else, and runs
inside the erasure function, which sets a transaction-local flag. Clients and
`service_role` still have no UPDATE grant on the table.

**Erasure versus a concurrent join.** Locking the user's existing membership
rows did not cover a join to a *new* gym that commits after the erasure's
`UPDATE`. That join would leave an erased person with an active membership.
Both paths now take one per-member advisory lock, `private.lock_member(user)`,
first, so whichever comes second sees the other's committed result:
- A join that waits behind an erasure sees the tombstone row in
  `private.erasure_tombstones` (auth uuid + ticket ref, no PII) and is
  refused with `403 account_erased`.
- An erasure that waits behind a join ends the membership that join just
  created.

**Erasure versus restore.** A restore from a dump taken before an erasure
brings back the person's PII and access, and loses the tombstone and audit
rows written after the dump. So the record of an erasure cannot live only in
the database:
- `npm run ops -- erase` appends every erasure to an **off-database ledger**
  (`OPS_ERASURE_LEDGER`, JSON lines of uuid + ticket ref + time, fsynced)
  *before* it touches the database.
- The restore runbook (OPERATIONS §6 step 3) requires
  `ops -- erasures replay` and then `ops -- erasures verify` (exit 0) before
  writers restart. Verify uses `private.erasure_status(user)`, which returns
  counts and booleans only.
- `tests/api/w5-erasure-restore.test.ts` proves this on two clones of the
  same data. `db:verify` proves it over a real `pg_dump`/`pg_restore`: before
  replay the restored desk would grant the erased member; after replay it
  denies them.

### 5. Deterministic rehearsal data and backup/restore proof

- `supabase/pilot/rehearsal_seed.sql` holds two isolated rehearsal gyms with
  every receptionist-facing state:
  - ready, lapsed, pending new phone, no device, suspended;
  - dual-gym member and fresh sign-up;
  - trusted reception tablets.

  All values are fixed: UUIDs, published rehearsal-only device secrets, and
  workout events with canonical idempotency keys. Check-in history is
  produced by the real decision function. It is **not** in `supabase/seed/`,
  so the automated fixture is unchanged. Apply it with
  `npm run db:reset -- --rehearsal`. It must never be applied to production.
  `tests/api/w5-rehearsal-seed.test.ts` proves it is identical across
  applications, that its keys are canonical, and that it drives the rehearsal
  script through the real APIs.
- `npm run db:verify` (also in CI) runs these steps:
  1. The static migration checks.
  2. Builds a database from empty by applying the shim and then **each
     migration on its own** in filename order, then the fixture and
     rehearsal seeds.
  3. `pg_dump -Fc` → `pg_restore` into an empty database.
  4. Compares every table's row count and content digest (`public`,
     `private`, `sales`, `auth`).
  5. Compares a schema digest of policies, RLS flags, relation and column
     grants, triggers (and whether they are enabled), function bodies,
     constraints, indexes and the Realtime publication.
  6. Proves the restored copy still enforces append-only `audit_events` and
     `reception_events`, and returns identical pilot metrics.
  7. Proves an erasure made after the dump survives the restore once the
     ledger is replayed (see §4).

  It prints sizes and timings, which give a local RTO baseline.

## Consequences

- A new route, table, `SECURITY DEFINER` function or migration that breaks
  the tenancy or privilege rules now fails CI without anyone needing to
  remember W1's deployment notes.
- Logs and metrics can go to any collector without a separate PII review.
  Their privacy is enforced in code and tested.
- Erasure keeps evidence intact while removing identity. This is a product
  and legal position the owner must confirm for the pilot (release gate,
  manual check M-ERASE).
- **Post-pilot items (not done here, deliberately):**
  - the W3 PWA shell: open `IdbOutboxStore` per user and call `flush` on
    `online`, on app start, on a timer and after sign-in;
    `navigator.storage.persist()`;
  - an explicitly scoped HTTP entrypoint or Next.js route handlers that
    mount `instrumentApi(mountApis(...))`, with `clientAddress` for the real
    proxy;
  - revoking W1's direct device INSERT grant;
  - a public-key device credential;
  - wiring `/metrics` and log shipping in the deployment.
