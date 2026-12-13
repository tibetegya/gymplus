# Phase 1 release gate: thin member pilot

> **Pilot go-live: BLOCKED.** All 17 manual checks (M-*) are unexecuted
> against the production Neon branch. The platform moved from Supabase to
> Neon (ADR 0006); production cutover is itself blocked on M-NEON-AUTH (owner
> decision: Managed Neon Auth has no SMS sign-in) and M-NEON-CUTOVER. The PWA shell and the HTTP entrypoint
> (`npm start`) now exist, so every M-* row can be executed (see "Running the
> manual checks" below), but none has been. The automated evidence below is
> not a go-live approval. Go-live needs every M-* row executed, dated and
> signed off by its named owner.

W5 (issue #3) is the release gate for the one-gym Kampala member pilot. This
document maps **every Phase 1 acceptance criterion** to the automated tests
that prove it and to the explicit manual checks that remain. CI (`npm run
lint`, `npm test`, `npm run db:verify`) must be green on the release commit.
Every manual check has a named accountable owner, plus blank "executed on"
and "signed off" fields. Those fields must be filled with a name and a date
before go-live.

`tests/unit/release-gate.test.ts` keeps this document honest. Every test file
referenced here must exist. Every quoted test title must appear in that file.
Every criterion of every Phase 1 issue must have a row.

## Verdict for this PR

| Area | State |
| --- | --- |
| **Pilot go-live** | **BLOCKED** (see the headline above) |
| Server, database, security tests, observability, ops scripts, runbooks | Ready for the manual checks. All automated rows below pass in CI. This is not a go-live verdict |
| Neon platform (ADR 0006) | **Staged, cutover BLOCKED.** On a fresh Neon dev branch with Neon Auth: `npm run neon:smoke` (migrations, roles, RLS, identity registration) and `npm run db:verify` pass, and live Neon Auth tokens were checked against the server verifier (ADR 0006 §8). `npm test` against Neon passes except the latency-bound realtime budgets and one superuser-only test (ADR 0006 §8); the full suite is green on local Postgres and in CI. Production branch not touched. Email OTP only; SMS sign-in needs an owner decision (M-NEON-AUTH). Cutover preparation (owners, gates G0–G8, rollback checkpoints, `npm run neon:cutover-preflight`): [NEON_CUTOVER_PREP.md](../runbooks/NEON_CUTOVER_PREP.md); nothing in it has been executed against production |
| PWA shell and HTTP entrypoint | **Built, not yet run against the production Neon branch.** `npm start` serves the APIs, the reception SSE stream and the member/reception PWA ([OPERATIONS.md §12](../runbooks/OPERATIONS.md#12-running-the-app-pwa-and-http-entrypoint)). Covered locally and in CI by `tests/api/http-entrypoint.test.ts`, `tests/unit/pwa-shell.test.ts` and the headless-Chrome `tests/browser/pwa-smoke.test.ts`. Rows marked **[PWA]** are now executable on real phones |
| Manual checks M-* | **Go-live blockers.** All 17 are unexecuted. Each has a named owner and empty date fields (table at the end) |

## How to produce the evidence

```sh
npm ci
npm run lint       # eslint + tsc --noEmit
npm test           # shim + migrations + fixture seeds on fresh PostgreSQL 16, then every test
npm run db:verify  # per-migration build from empty + pg_dump/pg_restore round trip; JSON report
NEON_SMOKE_DATABASE_URL=... npm run neon:smoke  # real migrations + Neon Auth on a Neon dev branch (not CI: needs Neon credentials)
```

Local evidence when this gate was written (Node 24.13, Docker postgres:16-alpine):

- `npm run lint`: exit 0.
- `npm test`: 490 tests, 116 suites, 490 pass, 0 fail. Baseline before W5 was 392.
  With the PWA shell and entrypoint: see the PR description for the current
  count (the browser smoke runs when Chrome/Chromium is available, as on CI).
- `npm run db:verify`: `result: OK`.
  - Six migrations applied one by one from empty.
  - 25 tables and 215 rows compared after restore.
  - The schema digest is equal. It covers policies, RLS flags, relation and
    column grants, triggers, functions, constraints, indexes and (before
    ADR 0006) the Realtime publication.
  - The restored `audit_events` and `reception_events` are still
    append-only, and pilot metrics are equal.
  - **Erasure survives the restore.** A rehearsal member is erased on the
    source after the dump. In the restored older copy, that member's name,
    membership and device are back and the desk would grant them. After
    `erasures replay`, verify reports 0 failures and the desk denies them
    (`denied:membership_inactive`).
  - Dump about 225 KB, restore under 1 s.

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
| W2-AC1 | Join by gym QR or directory, authenticate, land in the selected gym only | `tests/api/join-flow.test.ts` "anonymous preview -> authenticate -> join -> land in that gym only" "open gym: directory join lands the member in that gym"; `tests/api/w5-member-journey.test.ts` "both gyms run the whole journey concurrently" | **[PWA]** M-PILOT-JOURNEY |
| W2-AC2 | Two gyms return distinct themes; no cross-tenant configuration or membership data | `tests/api/tenant-switch.test.ts` "gym A and gym B members each receive only their own theme, rules and subscription" | **[PWA]** M-THEME: visual check of both themes on a phone |
| W2-AC3 | Join tokens opaque, rotatable, rate-limited, no internal ids | `tests/api/join-flow.test.ts` "tokens are opaque, stored only as a digest" "rotation invalidates the previous token immediately"; `tests/api/rate-limit.test.ts` "repeated invalid tokens lock the address out of token checks" | M-CLIENT-ADDRESS: `clientAddress` configured for the real proxy |
| W2-AC4 | Device registration/recovery explicit, auditable, clear denied state | `tests/api/devices.test.ts` "first device is trusted; later ones are pending with a pairing code" "staff approve the pending device with its code after an in-person check"; `tests/api/w5-concurrency.test.ts` "two phones registering at once" | M-REHEARSAL (device recovery row) |
| W2-AC5 | Client cannot switch tenants by changing request parameters | `tests/api/tenant-switch.test.ts` "selecting another gym via the selector header is denied and audited" "tenant/identity fields in request bodies are rejected outright"; `tests/api/w5-cross-tenant-matrix.test.ts` "every declared route is covered by the matrix" | — |

## W3: openGym adapter, approved media, offline workout sync (issue #2)

| AC | Criterion | Automated proof | Manual check |
| --- | --- | --- | --- |
| W3-AC1 | Browse approved exercise content and log a workout offline | `tests/api/workout-sync.test.ts` "members get the catalogue with an ETag for offline caching" "a session logged with no network is kept locally, then synced exactly once after reconnect"; `tests/browser/pwa-smoke.test.ts` "member and reception tablet run join -> device -> offline workout -> check-in end to end" | **[PWA]** M-OFFLINE: airplane-mode workout on a real phone, then reconnect |
| W3-AC2 | Reconnect reconciles each event at most once with tenant isolation | `tests/api/workout-sync.test.ts` "concurrent replays of the same batch" "a gym-A event replayed to gym B"; `tests/api/w5-member-journey.test.ts` "both gyms run the whole journey concurrently" | — |
| W3-AC3 | Duplicate retries idempotent and shown as synced | `tests/api/workout-sync.test.ts` "lost response: the server commits, the phone retries"; `tests/unit/observability.test.ts` "workout sync results feed the duplicate and failure rates" | — |
| W3-AC4 | Failed syncs recoverable, never silently lost | `tests/api/workout-sync.test.ts` "membership suspended while offline: entries fail visibly"; `tests/unit/workout-outbox.test.ts`; `tests/unit/pwa-shell.test.ts` "flush triggers: app start or sign-in, every online event and the timer, and stop() removes them" "known offline: no attempt is spent; back online: network-backoff entries are sent at once" | **[PWA]** M-OUTBOX-TRIGGERS: flush on `online`, start, timer, sign-in, on a real phone |
| W3-AC5 | Docs identify pinned commit, AGPL boundary, attribution, media provenance | `tests/unit/exercise-media-boundary.test.ts`; `tests/unit/repo-boundaries.test.ts` "committed exercise-media inventory satisfies the provenance contract" | M-AGPL, **[PWA]** M-ATTRIB |

## W4: reception QR challenge, access decision, live pass (issue #1)

| AC | Criterion | Automated proof | Manual check |
| --- | --- | --- | --- |
| W4-AC1 | Valid check-in records an audit row and reaches the receptionist in realtime | `tests/api/access-flow.test.ts` "is granted, audited, and reaches the gym" "over real HTTP the tablet receives the event as Server-Sent Events"; `tests/browser/pwa-smoke.test.ts` "member and reception tablet run join -> device -> offline workout -> check-in end to end" | M-REALTIME: Supabase Realtime subscription on the real project delivers `reception_events` to a staff session |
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
| W5-AC1 | A repeatable run proves the complete member journey across two isolated fixtures | `tests/api/w5-member-journey.test.ts` "both gyms run the whole journey concurrently and each stays inside its own tenant"; `tests/api/w5-rehearsal-seed.test.ts` "is deterministic" "drives the receptionist rehearsal through the real APIs" | **[PWA]** M-PILOT-JOURNEY on real phones |
| W5-AC2 | Security and failure-path tests cover cross-tenant access, replay, idempotency, offline retry, expired access and device mismatch | `tests/api/w5-cross-tenant-matrix.test.ts` (all 24 routes, including the `GET /api/reception/stream` SSE route over real HTTP) "every declared route is covered by the matrix" "the reception SSE stream is in the matrix and every node:http handler file declares its route" "a gym B tablet streaming with desk_ref=<gym A desk> receives none of gym A" "no probe leaked gym A data"; `tests/api/w5-concurrency.test.ts` "eight simultaneous joins by one person"; `tests/db/w5-hardening.test.ts` "authenticated clients can execute only the RLS helpers and the invitation RPC"; `tests/api/access-flow.test.ts` "device mismatch, pending device and no device"; `tests/api/workout-sync.test.ts` "rate limiting backs off with Retry-After" | — |
| W5-AC3 | Pilot runbook: setup, daily operations, denied access, recovery, escalation | [RECEPTIONIST_PILOT_RUNBOOK.md](../runbooks/RECEPTIONIST_PILOT_RUNBOOK.md), [OPERATIONS.md](../runbooks/OPERATIONS.md); `tests/unit/release-gate.test.ts` "runbooks cover every required topic" | M-REHEARSAL: receptionist walk-through of runbook §9 with the manager |
| W5-AC4 | Observability supports the pilot success measures while minimizing sensitive data | `tests/unit/observability.test.ts` "only allowlisted primitive fields are written" "a 500 gets a request id in the body and a redacted diagnostic"; `tests/api/w5-member-journey.test.ts` "structured events and counters carry the pilot measures and no identifiers or secrets" "pilot metrics per gym match the journey"; `tests/db/w5-hardening.test.ts` "reports check-ins by decision and reason" | M-OBS-WIRING: log shipping and the internal `/metrics` listener in the deployment |
| W5-AC5 | Backup/restore and retention documented and verified in a reproducible local procedure | `npm run db:verify` (CI step); `tests/unit/migrations.test.ts` "are uniquely and strictly ordered"; `tests/db/w5-hardening.test.ts` "deletes expired short-lived state only" "clears identifiers, ends access everywhere and keeps pseudonymous ledgers"; `tests/api/w5-concurrency.test.ts` "after erasure the member is refused" "a join that arrives while an erasure holds the member lock waits" "racing erasure against a join to another gym never leaves an erased person with an active membership"; `tests/api/w5-erasure-restore.test.ts` "the older copy still has the member" "replaying the ledger removes the PII and access again, and verify passes" "after replay the member" | M-BACKUP, M-RETENTION, M-ERASE |

## Manual checks (go-live blockers; owner sign-off required)

Every row below blocks go-live until it has an execution date and a sign-off
(name and date). The accountable owner for every row is **`tibetegya`**, the
repository owner. The owner either runs the check or
delegates it to the "performed by" role, and records that person's name when
signing off. No row has been executed yet. Dates use `YYYY-MM-DD`; "pending"
means not done.

| ID | Check | Accountable owner | Performed by | Executed on | Signed off (name, date) | Status |
| --- | --- | --- | --- | --- | --- | --- |
| M-DEPLOY | Migrations applied in order to the production Neon branch (after a child-branch rehearsal with `npm run neon:smoke`); OPERATIONS §3 catalog queries return the pinned results; shim, fixture and rehearsal seeds **not** applied | `tibetegya` | Engineer on deploy | pending | pending | **Go-live blocker** |
| M-CLIENT-ADDRESS | `clientAddress` returns the proxy-established client IP for every API | `tibetegya` | Engineer on deploy | pending | pending | **Go-live blocker** |
| M-SECRETS | No `SUPABASE_*` variable in any environment; `GYMPLUS_DATABASE_URL` uses the least-privilege `gymplus_app` role (not `neondb_owner`) and is server-only; `GYMPLUS_PASS_KEY` ≥ 32 random chars; no Neon connection string in the repo, CI logs or tickets; `OPS_ERASURE_LEDGER` location set up outside the database | `tibetegya` | Engineer on deploy | pending | pending | **Go-live blocker** |
| M-REALTIME | On the deployed app (direct Neon endpoint), a staff tablet receives `reception_events` over the SSE stream within seconds; a member session cannot open the stream | `tibetegya` | Engineer on deploy | pending | pending | **Go-live blocker** |
| M-AGPL | Deployed fork `meta` reports the pinned upstream commit, the canonical fork URL and a **public** `source_commit`; fork keeps LICENSE/NOTICE; no Gym visual media in its history (OPERATIONS §10) | `tibetegya` | Engineer on deploy | pending | pending | **Go-live blocker** |
| M-ATTRIB | **[PWA]** "Source" link and About/Open-source attribution visible in the app | `tibetegya` | Product owner | pending | pending | **Go-live blocker** |
| M-BACKUP | Backup schedule, PITR availability, RPO/RTO targets and storage confirmed. One restore drill into a scratch database, **including §6 step 3 (erasure ledger replay + verify exit 0)**, done (OPERATIONS §6) | `tibetegya` | Engineer on deploy | pending | pending | **Go-live blocker** |
| M-RETENTION | Evidence/finance retention period for ledgers decided; `npm run ops -- purge` scheduled | `tibetegya` | Product owner | pending | pending | **Go-live blocker** |
| M-ERASE | Owner accepts the erasure position (identity removed, pseudonymous ledgers kept, dumps age out within 30 days, ledger replayed on every restore) and the Neon Auth identity step (`neon neon-auth user delete`, re-done after every restore) | `tibetegya` | Product owner | pending | pending | **Go-live blocker** |
| M-OBS-WIRING | Logs shipped from stdout; `/metrics` internal-only; alerts from OPERATIONS §5 configured | `tibetegya` | Engineer on deploy | pending | pending | **Go-live blocker** |
| M-REHEARSAL | Receptionist and manager complete the runbook §9 rehearsal on real devices (tablet + phones) | `tibetegya` | Pilot gym manager (name recorded at sign-off) | pending | pending | **Go-live blocker** |
| M-THEME | **[PWA]** Both rehearsal gyms render their own theme on a phone | `tibetegya` | Product owner | pending | pending | **Go-live blocker** |
| M-OFFLINE | **[PWA]** Airplane-mode workout on a real phone syncs once after reconnect | `tibetegya` | Engineer on deploy | pending | pending | **Go-live blocker** |
| M-OUTBOX-TRIGGERS | **[PWA]** On a real phone, the PWA flushes on `online`, app start, the 60 s timer and after sign-in, and requests `navigator.storage.persist()` (wired in `src/web/sync.ts`; verify on the deployed app) | `tibetegya` | Engineer on deploy | pending | pending | **Go-live blocker** |
| M-PILOT-JOURNEY | **[PWA]** One real member completes join → device → workout → check-in at the pilot desk | `tibetegya` | Pilot gym manager with the engineer | pending | pending | **Go-live blocker** |
| M-NEON-AUTH | Owner decides sign-in (email-only, email + linked phone with an SMS webhook, or self-managed Better Auth; ADR 0006 §5); production branch has custom SMTP, the production origin as a trusted domain, localhost disabled, **email/password sign-in disabled** (`neon neon-auth config email-password get` shows Enabled false; `npm run neon:smoke` prints no WARN), Data API off; email OTP sign-in, reload, 15-minute token refresh and sign-out verified on the pilot's Android and iOS phones (partitioned cookie) | `tibetegya` | Product owner with the engineer | pending | pending | **Go-live blocker** |
| M-NEON-CUTOVER | ADR 0006 §9 executed: `gymplus_app` role created; Supabase data either intentionally discarded or migrated with an operator-verified old-id → new-id map; every phone's outbox empty before switch; all `SUPABASE_*` removed; Supabase project decommissioned only after the retention window | `tibetegya` | Engineer on deploy | pending | pending | **Go-live blocker** |

## Running the manual checks

Exact steps live in [OPERATIONS.md §12](../runbooks/OPERATIONS.md#12-running-the-app-pwa-and-http-entrypoint)
(deploy and configure `npm start` against the production Neon branch) and the
[receptionist runbook §9](../runbooks/RECEPTIONIST_PILOT_RUNBOOK.md#9-rehearsal-script-before-go-live).
Run them on the real project, never against the local `npm run dev` stand-in:
`npm run dev` replaces Neon Auth with a throwaway signing key and cannot
sign off any M-* row.

| Check | How, once `npm start` is deployed behind HTTPS |
| --- | --- |
| **M-THEME** | Sign in on a phone in each rehearsal gym; the header colours and logo differ per gym |
| **M-OFFLINE** | Phone: Workout → Start workout → Log set; airplane mode; Log set (badge *pending*); close and reopen the app (it loads from the service worker); airplane mode off; the badge turns *synced*; ops metrics show the set once |
| **M-OUTBOX-TRIGGERS** | As M-OFFLINE, plus: reopen the app online (start trigger), sign out and in (sign-in trigger), wait 60 s with a pending set while online but with the API blocked by the proxy (timer). In the browser devtools, `navigator.storage.persisted()` is `true` on an installed PWA |
| **M-ATTRIB** | The footer shows *About & source* and *Source* on every screen; the Workout screen shows the openGym attribution; About lists the fork URL and served commit |
| **M-PILOT-JOURNEY** | One real member: wall QR (owner: *Join QR* tab) → sign in by email code (or the M-NEON-AUTH choice) → join → *Register this phone* → log a workout → scan the desk QR with the phone camera → *Checked in* on the phone and on the tablet |
| **M-REALTIME** | Open *Reception* on the tablet, check a member in at the desk, and see the row appear without reloading; sign in as a member and confirm `/api/reception/stream` answers 403 |
| **M-NEON-AUTH** | On each pilot phone: enter email → receive code (custom SMTP sender) → signed in; reload (still signed in); wait > 15 min and use the app (token refreshed); sign out (Neon Auth session ended, `/token` → 401) |

## Out of scope (unchanged)

Payments and payment webhooks, WhatsApp outreach, hardware gates (`esp32_relay`),
Apple HealthKit/Fitness, multi-branch analytics, and any UI beyond the thin
Phase 1 shell (member PWA and reception tablet screens). P1 live lead
ingestion stays off.
