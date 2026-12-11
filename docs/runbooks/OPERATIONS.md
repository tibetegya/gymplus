# Gymplus pilot operations runbook

Audience: the engineer or operator who runs the pilot backend. For the
front-desk procedures, see [RECEPTIONIST_PILOT_RUNBOOK.md](RECEPTIONIST_PILOT_RUNBOOK.md).
For the design, see [ADR 0005](../adr/0005-w5-pilot-hardening.md). For the
go/no-go evidence, see [PHASE1_RELEASE_GATE.md](../release/PHASE1_RELEASE_GATE.md).

> **Current state of `main`.** The repository holds the server-side APIs,
> database, tests and ops scripts. It has **no UI and no HTTP start
> script**, so there is nothing that serves the APIs to a browser.
> `npm run` has `lint`, `typecheck`, `test`, `test:unit`, `db:reset`,
> `db:verify`, `ops` and `leads:purge` only. Every procedure below that needs
> the member PWA or the reception tablet UI is marked **[needs PWA]**. It can
> be rehearsed through the APIs and the test harness until the PWA shell
> exists, but not with real phones.

## 1. Local setup and verification

Requires Node ≥ 22.18 and either Docker or a PostgreSQL ≥ 15 superuser URL.

```sh
npm ci
npm run lint        # eslint + tsc --noEmit
npm test            # fresh postgres:16-alpine (or $DATABASE_URL): shim + migrations + seeds, then every test
npm run db:verify   # migration ordering + pg_dump/pg_restore round trip, JSON report, exit 1 on mismatch
npm run db:reset                 # schema + fixture seeds only; prints the URL (container keeps running)
npm run db:reset -- --rehearsal  # ...plus the W5 rehearsal gyms (supabase/pilot/rehearsal_seed.sql)
```

`npm test` and `npm run db:reset` start a `postgres:16-alpine` container when
`DATABASE_URL` is unset. `db:reset` leaves the container running; stop it
with `docker stop <id>` when done. `db:verify` creates and drops
`gymplus_verify_src` and `gymplus_verify_restore` on the target server. Never
point it, or any test command, at a production server.

## 2. Environment and secrets checklist

| Variable | Where | Rule |
| --- | --- | --- |
| `SUPABASE_URL` | server | Issuer is `$SUPABASE_URL/auth/v1`; JWKS from `/auth/v1/.well-known/jwks.json` |
| `SUPABASE_SERVICE_ROLE_KEY` | server only | Bypasses RLS. Read only in `src/server/env.ts`; never `NEXT_PUBLIC_*`, never logged (lint and tests enforce this) |
| `SUPABASE_JWT_SECRET` | server only, **legacy** | Remove it once the project issues asymmetric (ES256/RS256) tokens; while it is unset, HS256 is refused |
| `GYMPLUS_PASS_KEY` | server only | ≥ 32 random characters. It only makes the live-pass code unpredictable and is never an access credential. Rotating it changes the codes on screen; nothing else |
| `OPENGYM_FORK_URL` | server only | Internal URL of the deployed AGPL fork service (see §10) |
| `OPS_DATABASE_URL` | operator shell only | Direct connection for `npm run ops`. Use a role that can `set role service_role` |
| `GOOGLE_PLACES_API_KEY`, `P1_PLACES_LIVE_SIGNOFF` | P1 only | Not needed for the member pilot (P1 is non-blocking) |

Deployment contracts that the code cannot enforce for you:

- **`clientAddress`**: every API's `clientAddress(req)` must return the real
  client address as set by *your* trusted proxy (e.g. the right-most
  `X-Forwarded-For` entry your edge appends). The default is the socket peer,
  which is wrong behind a proxy. When it returns nothing, requests fail closed
  with `500 client_address_unavailable`.
- **`onUnexpectedError`**: pass `obs.unexpectedError('<surface>')` (§5).
  Never `console.error(error)`, because a raw pg error carries row values in
  `detail`.
- **Body limit**: mount with `toNodeHandler(api, { maxBodyBytes: WORKOUT_MAX_BODY_BYTES })`
  (64 KiB) or an equivalent framework limit.
- **Realtime**: `public.reception_events` must be in the `supabase_realtime`
  publication. The W4 migration adds it when the publication exists.

## 3. Deploying the database

1. On the release commit, run `npm run lint && npm test && npm run db:verify`
   (CI runs all three).
2. Back up production first (§6) and keep the dump until the release is
   accepted.
3. Apply `supabase/migrations/*.sql` **in filename order**
   (`supabase db push` / `supabase migration up`). Migrations are forward
   only. A migration that drops or truncates is rejected by
   `scripts/lib/migrations.ts`; such a change needs its own reviewed plan.
4. **Never** apply `supabase/tests/supabase_shim.sql` (test stand-in for
   Supabase roles), `supabase/seed/*.sql` (test fixture) or
   `supabase/pilot/rehearsal_seed.sql` (published fake identities and device
   secrets) to production.
5. Post-deploy checks (as a superuser, read-only):

   ```sql
   -- every table has RLS; expect zero rows
   select n.nspname, c.relname from pg_class c join pg_namespace n on n.oid = c.relnamespace
    where c.relkind = 'r' and n.nspname in ('public','private','sales') and not c.relrowsecurity;
   -- clients can execute only the RLS helpers + respond_to_gym_invitation
   select n.nspname, p.proname from pg_proc p join pg_namespace n on n.oid = p.pronamespace
    where n.nspname in ('public','private','sales') and has_function_privilege('authenticated', p.oid, 'EXECUTE');
   -- the receptionist feed is published
   select * from pg_publication_tables where tablename = 'reception_events';
   ```

   The expected results are pinned in `tests/db/w5-hardening.test.ts` and
   `tests/db/rls-policies.test.ts`.

## 4. Pilot configuration ("feature flags")

The pilot has no runtime flag service. Every switch below is a reviewed
setting that already exists:

| Setting | Where | Pilot value / note |
| --- | --- | --- |
| Directory join on/off per gym | `gym_onboarding_settings.directory_listed`, `directory_join_enabled` (owner/admin) | Pilot gym: listed; open join only if the owner wants walk-ins without the wall QR |
| QR join on/off | rotate or revoke the gym's join token (`POST /api/staff/join-tokens/rotate`, `/revoke`) | Revoke closes QR joins immediately |
| Device switch limit | `gym_onboarding_settings.device_switch_limit` / `device_switch_window_days` | Default 2 per 30 days; owner/admin may override with a recorded reason |
| Challenge TTL | `createAccessApi({ challengeTtlSeconds })`, 5–120 s (DB cap 120 s) | 30 s |
| Rate limits | `DEFAULT_RATE_LIMITS` (W2/W3) and `DEFAULT_ACCESS_LIMITS` (W4), overridable via `limits` | Defaults. A shared front-desk Wi-Fi allows 300 check-ins/min per address |
| Catalogue source | `OPENGYM_FORK_URL` | Unset means no catalogue: members get `503 catalog_unavailable`; logging still works |
| Gate mode | `gyms.gate_mode` | `reception_qr` only (`esp32_relay` hardware is out of scope) |
| P1 live lead ingestion | `docs/leads/places-live-signoff.json` + env | Off for the pilot (non-blocking track) |

## 5. Observability

Wire it once where the APIs are mounted (see ADR 0005 §3):

```ts
const obs = createObservability();               // JSON lines on stdout -> your log shipper
const api = instrumentApi(mountApis(onboardingApi, workoutApi, accessApi), obs, { surface: 'pilot' });
// each API: onUnexpectedError: obs.unexpectedError('onboarding' | 'workouts' | 'access')
// internal-only: GET /metrics -> obs.renderPrometheus()
```

**Privacy guarantees (tested):**

- Events carry only allowlisted fields.
- Strings are scrubbed (ids, emails, phones, JWTs, bearer credentials, join
  tokens, challenges, idempotency keys, long secrets).
- Routes are templates, and unknown paths become `unmatched`.
- No headers, query strings or bodies are logged.
- 500 diagnostics carry class, SQLSTATE, constraint and first `src/` frame
  only.

| Pilot success measure | Source |
| --- | --- |
| Onboarding completion (joined → trusted device → first check-in) | `npm run ops -- metrics --gym <slug>` → `onboarding` |
| Valid vs denied check-ins, by reason | metrics → `check_ins`; live: `gymplus_check_ins_total{decision,reason}` |
| Receptionist time per check-in | metrics → `desk.seconds_per_check_in_p50/p90` (gap between consecutive decisions at a desk during a queue) and `check_ins.scan_to_decision_seconds_*` |
| Workout sync failure / duplicate rate | live only: `gymplus_workout_sync_events_total{status}`, `gymplus_workout_sync_requests_total{status}`, `obs.pilotSummary()` |
| Workout adoption | metrics → `workouts.events_stored`, `members_syncing`, `sessions` |
| Device friction | metrics → `devices`; live: `gymplus_device_verifications_total{state}`, `gymplus_device_switches_total` |
| API health | `gymplus_http_requests_total{route,status}`, `gymplus_http_request_duration_ms`, `gymplus_server_errors_total{surface}` |

Suggested alerts:

- any `gymplus_server_errors_total` increase;
- check-in p90 above 2 s;
- `gymplus_check_in_rejections_total{reason="challenge_expired"}` above 20% of
  scans in 15 min (the tablet is not rotating, or its clock or network is
  bad);
- workout sync failure rate above 5% in a day;
- no `access.challenge_issued` from an open desk for 5 min.

## 6. Backup and restore

**Expectations for the pilot.** Confirm these with the owner before go-live;
they are manual check M-BACKUP.

- **RPO ≤ 24 h, with PITR ≤ 5 min where available.** Take a nightly logical
  dump (`pg_dump -Fc`) of the Gymplus database, plus WAL archiving or
  Supabase PITR if the hosting plan provides it.
- **RTO ≤ 2 h** to a fresh database.
- Keep dumps encrypted, off the database host, for 30 days. Dumps contain
  personal data: profiles and phone numbers. Restrict access to the
  operators.
- **Restore drill before go-live and monthly**, into a scratch database, never
  over production.

**Reproducible local procedure (verified in CI):** `npm run db:verify`.

1. It builds a database from empty, one migration at a time, then the
   fixture and rehearsal data, which populates every ledger.
2. It takes a `pg_dump --format=custom` and restores it with
   `pg_restore --exit-on-error` into an empty database.
3. It proves the two databases are identical: per-table row counts and
   content digests across `public`, `private`, `sales` and `auth`, plus a
   schema digest of policies, RLS flags, grants, triggers and their enabled
   state, function bodies and the Realtime publication.
4. It proves the restored audit trail is still append-only and that pilot
   metrics match.

It prints `dump_bytes`, `dump_ms` and `restore_ms`.

**Production restore runbook:**

1. Declare an incident (§9, SEV-1 if members cannot check in). Pause writers
   by stopping the API deployment, so the desk falls back to the manual list
   (receptionist runbook §6).
2. Pick the dump or PITR target. Restore into a **new** database:
   `createdb gymplus_restore && pg_restore --exit-on-error -d gymplus_restore <dump>`.
   On hosted Supabase, use the dashboard restore or PITR into a new project
   instead.
3. Verify on the restored database:
   - the §3 post-deploy queries;
   - `select count(*) from public.audit_events` against the last known
     figure;
   - the append-only trigger still blocks updates: run
     `begin; update public.audit_events set action = 'x.y' where id = (select id from public.audit_events limit 1); rollback;`
     and expect the error `audit_events is append-only`;
   - `npm run ops -- metrics --gym <slug>` against yesterday's figures.
4. Point the API at the restored database, start it, and run a test check-in
   at the desk.
5. Record what was lost between the restore point and the incident. Workout
   events still queued on phones re-sync automatically (the outbox is
   idempotent). Check-ins after the restore point are gone from the ledger;
   reconcile them from the paper fallback list.

## 7. Retention and deletion

| Data | Retention | How it is removed |
| --- | --- | --- |
| Rate-limit windows (digests only) | 1 day | `npm run ops -- purge` (schedule hourly or daily) |
| Unconsumed expired QR challenges (digests) | 1 day | `ops -- purge` |
| Expired device pairing codes (salted digests) | 1 day | `ops -- purge` |
| Consumed challenges | with their access decision | never purged separately (FK) |
| `audit_events`, `access_decisions`, `reception_events`, `device_switches`, `workout_events`, `transactions` | life of the pilot plus the period the owner sets for evidence and finance (manual check M-RETENTION) | append-only; never deleted by the app. Erasure removes identity, not rows |
| Profiles (name, phone), device labels | while the person is a member | member erasure (below) |
| P1 Places cache | ≤ 30 days | `npm run leads:purge` / pg_cron (P1 runbook) |
| Database dumps | 30 days | backup tooling |

### Member erasure procedure

A receptionist never performs erasure. They pass the request on (receptionist
runbook §8).

1. Log the request in the tracker and assign a ticket id, e.g. `DPR-2027-004`.
   Verify the requester's identity in person or through the account's own
   signed-in session. Do not paste names or phone numbers into the ticket
   title.
2. Find the auth user id from Supabase Auth (dashboard or admin API) using
   the identity you verified.
3. Run
   `OPS_DATABASE_URL=… npm run ops -- erase --user <uuid> --ref DPR-2027-004 --confirm`.
   In one transaction it:
   - ends every membership, so access stops at once;
   - cancels live plans, revokes devices, clears device labels and deletes
     pairing codes;
   - clears the profile name and phone;
   - blanks the person's name on past receptionist-feed rows;
   - writes one `privacy.member_erased` audit row per gym.

   It prints counts only.
4. Remove the Auth identity: Supabase Auth admin "update user" to clear the
   phone, replace the email with `erased+<uuid>@invalid`, and ban the user.
   **Do not hard-delete** the auth user. Ledgers reference the membership
   (FK restrict), so a delete would fail.
5. What remains: pseudonymous ids in the append-only ledgers, kept as
   security and financial evidence. Also any free text staff typed into
   device-switch override reasons. Staff are told never to type personal data
   there. Reply to the requester and close the ticket with the printed
   counts.

## 8. Support and debugging

- **Every API response carries `x-request-id`**, and 500 bodies include
  `request_id`. Ask for it (or for the time, desk and gym) and search the
  logs for that id. The `server.error` event has the class, SQLSTATE,
  constraint and code location.
- **Why was a member denied?** The receptionist feed and the member's app
  show the reason and next action. To check the server side for a member,
  replacing the id placeholders:

  ```sql
  -- access ledger for one membership (owner/admin can read this under RLS; operators as superuser)
  select decided_at, decision, reason from public.access_decisions where membership_id = '<membership uuid>' order by decided_at desc limit 20;
  -- what the server refused or audited for one actor
  select occurred_at, action, result, reason, metadata from public.audit_events where actor_user_id = '<auth uuid>' order by occurred_at desc limit 50;
  -- entitlement as the desk sees it (database current_date, UTC)
  select status, starts_on, expires_on from public.subscriptions where membership_id = '<membership uuid>';
  ```

- **Challenge rejections** (`invalid_challenge`, `challenge_expired`,
  `challenge_used`) write no decision. They appear in `audit_events` as
  `access.check_in` / `denied` with the reason. Ten rejections in 10 minutes
  lock the member out of check-in for the window (`429`, `Retry-After`).
- **Date boundary.** Plans are judged on the **database's `current_date`**
  (UTC). A plan ending "today" is valid until 03:00 Kampala time the next
  morning.
- **Do not** export reception or audit data to chat tools. Use request ids
  and ticket references in conversations.

## 9. Incident severity and escalation

| Severity | Examples | Who acts | Target |
| --- | --- | --- | --- |
| SEV-1 | No check-ins possible at the pilot gym; suspected data exposure or cross-tenant leak; credential leak (service-role key, pass key) | On-call engineer + owner, immediately | Acknowledge 15 min; desk fallback active at once |
| SEV-2 | Feed not updating but check-ins work; workout sync failing for many members; catalogue down | On-call engineer | Acknowledge 1 h; fix same day |
| SEV-3 | Single member's device or plan problem; cosmetic issues | Gym manager, then engineer via ticket | Next business day |

Steps for SEV-1 data exposure:

1. Rotate the exposed secret. For the service-role key, rotate the JWT
   signing keys and service key in Supabase. For `GYMPLUS_PASS_KEY`, redeploy
   with a new value.
2. Preserve logs and `audit_events`, which are append-only.
3. Identify the affected gyms and people through the audit trail.
4. The owner decides on notification under Uganda's Data Protection and
   Privacy Act obligations. Get legal advice; this runbook is not legal
   advice.

## 10. Release checklist: openGym fork, AGPL and media boundary

Do this at every release that changes the fork deployment, the catalogue
adapter or the media inventory. The automated parts run in CI.

- [ ] `docs/licensing/opengym.pin.json`, `OPENGYM_BOUNDARY.md`,
      `THIRD_PARTY_NOTICES.md` and `OPENGYM_PIN` agree.
      Automated: `tests/unit/repo-boundaries.test.ts`,
      `tests/unit/exercise-media-boundary.test.ts`.
- [ ] The deployed fork's `GET /gymplus/v1/meta` reports:
  - `upstream_commit = 97f0c91925106f505838e22e7cdc9ce49a323deb`;
  - `source_url = https://github.com/tibetegya/opengym-gymplus`;
  - a `source_commit` that **exists publicly** in that repository.

  The adapter refuses anything else with 503, but the operator must confirm
  the commit is pushed and public: AGPL §13 source offer. (Manual, M-AGPL.)
- [ ] The published fork still carries upstream `LICENSE`, `NOTICE.md` (with
      the app-store exception) and copyright lines, and its history contains
      no `catalogue/media/` (Gym visual) files. (Manual, M-AGPL.)
- [ ] `docs/licensing/exercise-media-inventory.json` passes
      `validateMediaInventory`. It is empty for the pilot, so every exercise
      shows the Gymplus placeholder. Any new entry needs
      `commercial_use_approved: true`, an approver and a licence reference.
      Automated.
- [ ] No image or video files and no AGPL source in this repository.
      Automated: `exercise-media-boundary.test.ts`.
- [ ] **[needs PWA]** The catalogue screen shows the "Source" link
      (`source.modified_source_url` at the deployed commit) and the
      About/Open-source screen shows the attribution from
      `THIRD_PARTY_NOTICES.md`. (Manual, M-ATTRIB.)

## 11. Post-pilot follow-ups (tracked, deliberately not in W5)

1. **W3 PWA shell and flush triggers**:
   - open `IdbOutboxStore.open({ userKey })` per signed-in user;
   - call `flush` on `online`, on app start, on a timer and after sign-in;
   - call `navigator.storage.persist()`;
   - mount the APIs with `instrumentApi` and the real `clientAddress`.

   Until this exists, the browser pilot cannot run.
2. An explicitly scoped HTTP entrypoint (or Next.js route handlers) and its
   deployment, including the internal `/metrics` endpoint and log shipping.
3. Revoke W1's direct `device_registrations` INSERT grant once the PWA is the
   only client (ADR 0002/0005).
4. Upgrade the device credential to a public-key digest with signed
   challenges (ADR 0004).
5. Schedule `npm run ops -- purge` (host cron, or pg_cron like P1) and
   automate the monthly restore drill.
