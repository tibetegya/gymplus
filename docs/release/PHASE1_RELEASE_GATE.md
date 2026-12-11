# Phase 1 release gate: thin member pilot

W5 (issue #3) is the release gate for the one-gym Kampala member pilot. This
document maps **every Phase 1 acceptance criterion** to the automated tests
that prove it and to the explicit manual checks that remain. CI (`npm run
lint`, `npm test`, `npm run db:verify`) must be green on the release commit.
Every manual check needs a named person and a date before go-live.

`tests/unit/release-gate.test.ts` keeps this document honest. Every test file
referenced here must exist. Every quoted test title must appear in that file.
Every criterion of every Phase 1 issue must have a row.

## Verdict for this PR

| Area | State |
| --- | --- |
| Server, database, security tests, observability, ops scripts, runbooks | **Ready.** All automated rows below pass in CI |
| Live browser pilot | **Blocked.** `main` has no UI and no HTTP start script. Needs the W3 PWA shell and an explicitly scoped entrypoint (post-pilot items 1–2 in [OPERATIONS.md §11](../runbooks/OPERATIONS.md#11-post-pilot-follow-ups-tracked-deliberately-not-in-w5)). Every row marked **[needs PWA]** waits on it |
| Manual checks M-* | Open. Each needs an owner sign-off (table at the end) |

## How to produce the evidence

```sh
npm ci
npm run lint       # eslint + tsc --noEmit
npm test           # shim + migrations + fixture seeds on fresh PostgreSQL 16, then every test
npm run db:verify  # per-migration build from empty + pg_dump/pg_restore round trip; JSON report
```

Local evidence when this gate was written (Node 24.13, Docker postgres:16-alpine):

- `npm run lint`: exit 0.
- `npm test`: 474 tests, 113 suites, 474 pass, 0 fail. Baseline before W5 was
  392.
- `npm run db:verify`: `result: OK`.
  - Six migrations applied one by one from empty.
  - 24 tables and 215 rows compared after restore, with the schema digest
    equal.
  - Restored audit trail still append-only; pilot metrics equal.
  - Dump about 220 KB, restore under 1 s.

The PR description records the CI run and head SHA.

## W1: identity, membership, tenancy, RLS, entitlements, audit (issue #4)

| AC | Criterion | Automated proof | Manual check |
| --- | --- | --- | --- |
| W1-AC1 | Two fixture gyms coexist; a member/admin cannot read or mutate the other gym's tenant rows | `tests/db/tenant-isolation.test.ts` "gym A admin cannot fetch a gym B row by primary key" "UPDATE of another gym’s rows affects nothing"; `tests/api/w5-cross-tenant-matrix.test.ts` "every declared route is covered by the matrix" | — |
| W1-AC2 | RLS tests cover `USING`, `WITH CHECK` and default deny | `tests/db/rls-policies.test.ts` "every table in public has row level security enabled" "admin UPDATE that would escalate a row to owner fails WITH CHECK" "owner/admin UPDATE on gyms is limited to rows USING admits"; `tests/db/w5-hardening.test.ts` "anon can execute no function in public, private or sales" | M-DEPLOY: run the OPERATIONS §3 catalog queries on the real Supabase project after migrating |
| W1-AC3 | Roles and entitlement states explicit and auditable; transactions `pending/paid/failed/refunded/void` | `tests/db/roles-entitlements.test.ts` "transaction states are exactly pending, paid, failed, refunded, void" "service role walks a valid lifecycle and each step is audited" | — |
| W1-AC4 | Audit rows identify actor, tenant, action, result, timestamp without secrets | `tests/db/audit.test.ts` "a client action is attributed to actor, tenant, action, result, timestamp" "the database redacts secrets even when inserted raw by the service role" | — |
| W1-AC5 | openGym/source/media boundary and attribution documented | `tests/unit/repo-boundaries.test.ts` "openGym boundary doc pins the exact release, commit, licence and media terms" | M-AGPL (below) |

## W2: onboarding, gym join, theming, device recovery (issue #5)

| AC | Criterion | Automated proof | Manual check |
| --- | --- | --- | --- |
| W2-AC1 | Join by gym QR or directory, authenticate, land in the selected gym only | `tests/api/join-flow.test.ts` "anonymous preview -> authenticate -> join -> land in that gym only" "open gym: directory join lands the member in that gym"; `tests/api/w5-member-journey.test.ts` "both gyms run the whole journey concurrently" | **[needs PWA]** M-PILOT-JOURNEY |
| W2-AC2 | Two gyms return distinct themes; no cross-tenant configuration or membership data | `tests/api/tenant-switch.test.ts` "gym A and gym B members each receive only their own theme, rules and subscription" | **[needs PWA]** M-THEME: visual check of both themes on a phone |
| W2-AC3 | Join tokens opaque, rotatable, rate-limited, no internal ids | `tests/api/join-flow.test.ts` "tokens are opaque, stored only as a digest" "rotation invalidates the previous token immediately"; `tests/api/rate-limit.test.ts` "repeated invalid tokens lock the address out of token checks" | M-CLIENT-ADDRESS: `clientAddress` configured for the real proxy |
| W2-AC4 | Device registration/recovery explicit, auditable, clear denied state | `tests/api/devices.test.ts` "first device is trusted; later ones are pending with a pairing code" "staff approve the pending device with its code after an in-person check"; `tests/api/w5-concurrency.test.ts` "two phones registering at once" | M-REHEARSAL (device recovery row) |
| W2-AC5 | Client cannot switch tenants by changing request parameters | `tests/api/tenant-switch.test.ts` "selecting another gym via the selector header is denied and audited" "tenant/identity fields in request bodies are rejected outright"; `tests/api/w5-cross-tenant-matrix.test.ts` "every declared route is covered by the matrix" | — |

## W3: openGym adapter, approved media, offline workout sync (issue #2)

| AC | Criterion | Automated proof | Manual check |
| --- | --- | --- | --- |
| W3-AC1 | Browse approved exercise content and log a workout offline | `tests/api/workout-sync.test.ts` "members get the catalogue with an ETag for offline caching" "a session logged with no network is kept locally, then synced exactly once after reconnect" | **[needs PWA]** M-OFFLINE: airplane-mode workout on a real phone, then reconnect |
| W3-AC2 | Reconnect reconciles each event at most once with tenant isolation | `tests/api/workout-sync.test.ts` "concurrent replays of the same batch" "a gym-A event replayed to gym B"; `tests/api/w5-member-journey.test.ts` "both gyms run the whole journey concurrently" | — |
| W3-AC3 | Duplicate retries idempotent and shown as synced | `tests/api/workout-sync.test.ts` "lost response: the server commits, the phone retries"; `tests/unit/observability.test.ts` "workout sync results feed the duplicate and failure rates" | — |
| W3-AC4 | Failed syncs recoverable, never silently lost | `tests/api/workout-sync.test.ts` "membership suspended while offline: entries fail visibly"; `tests/unit/workout-outbox.test.ts` | **[needs PWA]** M-OUTBOX-TRIGGERS: flush on `online`, start, timer, sign-in (post-pilot item 1) |
| W3-AC5 | Docs identify pinned commit, AGPL boundary, attribution, media provenance | `tests/unit/exercise-media-boundary.test.ts`; `tests/unit/repo-boundaries.test.ts` "committed exercise-media inventory satisfies the provenance contract" | M-AGPL, **[needs PWA]** M-ATTRIB |

## W4: reception QR challenge, access decision, live pass (issue #1)

| AC | Criterion | Automated proof | Manual check |
| --- | --- | --- | --- |
| W4-AC1 | Valid check-in records an audit row and reaches the receptionist in realtime | `tests/api/access-flow.test.ts` "is granted, audited, and reaches the gym" "over real HTTP the tablet receives the event as Server-Sent Events" | M-REALTIME: Supabase Realtime subscription on the real project delivers `reception_events` to a staff session |
| W4-AC2 | Expired or device-mismatched access denied with next action and no false success | `tests/api/access-flow.test.ts` "expired membership: 403, renew_at_reception" "device mismatch, pending device and no device are denied with device next steps" | M-REHEARSAL |
| W4-AC3 | Replayed or duplicated challenges cannot create duplicate check-ins | `tests/api/access-security.test.ts` "concurrent presentations of one challenge produce exactly one decision"; `tests/api/w5-concurrency.test.ts` "a double-tapped scan" | — |
| W4-AC4 | Receptionist receives only minimum display data | `tests/api/access-flow.test.ts` "tablet payloads never carry ids, phone, email, full name or device data" | — |
| W4-AC5 | Live pass changes over time and is never proof of authorization | `tests/api/access-flow.test.ts` "rotates every window, is stable within a window" "the server never accepts a pass code" | — |

## P1: lead discovery track (issue #6), non-blocking for the pilot

| AC | Criterion | Automated proof | Manual check |
| --- | --- | --- | --- |
| P1-AC1 | Reruns idempotent, no duplicate leads | `tests/db/leads-pipeline.test.ts` "re-running the same source data creates no duplicates and changes nothing material" | — |
| P1-AC2 | Stored source identity, normalized fields, score inputs/result, audit timestamps | `tests/db/leads-pipeline.test.ts` "durable lead + cached normalized content + run + events" | — |
| P1-AC3 | No prohibited third-party content, no outreach | `tests/db/leads-pipeline.test.ts` "the sales schema has no column for reviews, photos, ratings, coordinates or message/outreach state" | — |
| P1-AC4 | Human review explicit and separate from gym/member authorization | `tests/db/leads-pipeline.test.ts` "no foreign key links sales and public (gym/member) tables in either direction" | — |
| P1-AC5 | Documented as non-blocking | `tests/unit/leads-boundaries.test.ts` | — (live ingestion stays off for the pilot) |

## W5: pilot hardening (issue #3)

| AC | Criterion | Automated proof | Manual check |
| --- | --- | --- | --- |
| W5-AC1 | A repeatable run proves the complete member journey across two isolated fixtures | `tests/api/w5-member-journey.test.ts` "both gyms run the whole journey concurrently and each stays inside its own tenant"; `tests/api/w5-rehearsal-seed.test.ts` "is deterministic" "drives the receptionist rehearsal through the real APIs" | **[needs PWA]** M-PILOT-JOURNEY on real phones |
| W5-AC2 | Security and failure-path tests cover cross-tenant access, replay, idempotency, offline retry, expired access and device mismatch | `tests/api/w5-cross-tenant-matrix.test.ts` "every declared route is covered by the matrix" "no probe leaked gym A data"; `tests/api/w5-concurrency.test.ts` "eight simultaneous joins by one person"; `tests/db/w5-hardening.test.ts` "authenticated clients can execute only the RLS helpers and the invitation RPC"; `tests/api/access-flow.test.ts` "device mismatch, pending device and no device"; `tests/api/workout-sync.test.ts` "rate limiting backs off with Retry-After" | — |
| W5-AC3 | Pilot runbook: setup, daily operations, denied access, recovery, escalation | [RECEPTIONIST_PILOT_RUNBOOK.md](../runbooks/RECEPTIONIST_PILOT_RUNBOOK.md), [OPERATIONS.md](../runbooks/OPERATIONS.md); `tests/unit/release-gate.test.ts` "runbooks cover every required topic" | M-REHEARSAL: receptionist walk-through of runbook §9 with the manager |
| W5-AC4 | Observability supports the pilot success measures while minimizing sensitive data | `tests/unit/observability.test.ts` "only allowlisted primitive fields are written" "a 500 gets a request id in the body and a redacted diagnostic"; `tests/api/w5-member-journey.test.ts` "structured events and counters carry the pilot measures and no identifiers or secrets" "pilot metrics per gym match the journey"; `tests/db/w5-hardening.test.ts` "reports check-ins by decision and reason" | M-OBS-WIRING: log shipping and internal `/metrics` in the deployment (post-pilot item 2) |
| W5-AC5 | Backup/restore and retention documented and verified in a reproducible local procedure | `npm run db:verify` (CI step); `tests/unit/migrations.test.ts` "are uniquely and strictly ordered"; `tests/db/w5-hardening.test.ts` "deletes expired short-lived state only" "clears identifiers, ends access everywhere and keeps pseudonymous ledgers"; `tests/api/w5-concurrency.test.ts` "after erasure the member is refused" | M-BACKUP, M-RETENTION, M-ERASE |

## Manual checks (owner sign-off required before go-live)

| ID | Check | Owner | Signed off |
| --- | --- | --- | --- |
| M-DEPLOY | Migrations applied in order to the real Supabase project; OPERATIONS §3 catalog queries return the pinned results; shim, fixture and rehearsal seeds **not** applied | Engineer | ☐ |
| M-CLIENT-ADDRESS | `clientAddress` returns the proxy-established client IP for every API | Engineer | ☐ |
| M-SECRETS | `SUPABASE_JWT_SECRET` removed once asymmetric keys are active; `GYMPLUS_PASS_KEY` ≥ 32 random chars; service-role key server-only | Engineer | ☐ |
| M-REALTIME | A staff session receives `reception_events` via Supabase Realtime on the real project; a member session receives nothing | Engineer | ☐ |
| M-AGPL | Deployed fork `meta` reports the pinned upstream commit, the canonical fork URL and a **public** `source_commit`; fork keeps LICENSE/NOTICE; no Gym visual media in its history (OPERATIONS §10) | Engineer + owner | ☐ |
| M-ATTRIB | **[needs PWA]** "Source" link and About/Open-source attribution visible in the app | Owner | ☐ |
| M-BACKUP | Backup schedule, PITR availability, RPO/RTO targets and storage confirmed; one restore drill into a scratch database done (OPERATIONS §6) | Engineer + owner | ☐ |
| M-RETENTION | Evidence/finance retention period for ledgers decided; `npm run ops -- purge` scheduled | Owner | ☐ |
| M-ERASE | Owner accepts the erasure position (identity removed, pseudonymous ledgers kept) and the Auth-identity step | Owner | ☐ |
| M-OBS-WIRING | Logs shipped from stdout; `/metrics` internal-only; alerts from OPERATIONS §5 configured | Engineer | ☐ |
| M-REHEARSAL | Receptionist and manager complete the runbook §9 rehearsal (today driven through the API harness; on devices once the PWA exists) | Gym manager | ☐ |
| M-THEME | **[needs PWA]** Both rehearsal gyms render their own theme on a phone | Owner | ☐ |
| M-OFFLINE | **[needs PWA]** Airplane-mode workout on a real phone syncs once after reconnect | Engineer | ☐ |
| M-OUTBOX-TRIGGERS | **[needs PWA]** PWA calls `flush` on `online`, app start, a timer and after sign-in; `navigator.storage.persist()` requested | Engineer | ☐ |
| M-PILOT-JOURNEY | **[needs PWA]** One real member completes join → device → workout → check-in at the pilot desk | Gym manager + engineer | ☐ |

## Out of scope (unchanged)

Payments and payment webhooks, WhatsApp outreach, hardware gates (`esp32_relay`),
Apple HealthKit/Fitness, multi-branch analytics, and any UI. P1 live lead
ingestion stays off.
