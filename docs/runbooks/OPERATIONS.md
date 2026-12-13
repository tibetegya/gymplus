# Gymplus pilot operations runbook

Audience: the engineer or operator who runs the pilot backend. For the
front-desk procedures, see [RECEPTIONIST_PILOT_RUNBOOK.md](RECEPTIONIST_PILOT_RUNBOOK.md).
For the design, see [ADR 0005](../adr/0005-w5-pilot-hardening.md). For the
go/no-go evidence, see [PHASE1_RELEASE_GATE.md](../release/PHASE1_RELEASE_GATE.md).

> **Current state of `main`.** The repository holds the server-side APIs,
> database, tests, ops scripts, and a thin PWA shell (member app and
> reception tablet screens) served by an HTTP entrypoint: `npm start`
> (production, §12) and `npm run dev` (local only, §12). The shell has not
> yet been run against the real Supabase project; every M-* check in the
> release gate is still pending.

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
| `OPS_ERASURE_LEDGER` | operator shell only | Path of the off-database erasure ledger (JSON lines: auth uuid, ticket ref, time; no names or phones). Keep it on durable storage **outside the database and its dumps**, backed up with the same retention as the ticket tracker, mode 0600. Required by `ops -- erase` and `ops -- erasures` (§6 step 3, §7) |
| `GOOGLE_PLACES_API_KEY`, `P1_PLACES_LIVE_SIGNOFF` | P1 only | Not needed for the member pilot (P1 is non-blocking) |
| `GYMPLUS_DATABASE_URL` | server only (`npm start`) | Direct or **session-mode** connection (the reception feed holds one `LISTEN` connection; a transaction pooler breaks it) with a role that can `set role authenticated` / `service_role`. Deliberately not `DATABASE_URL`, which the test commands treat as a disposable server |
| `SUPABASE_ANON_KEY` | server, **public value** | Sent to browsers via `/config.json` for Supabase Auth sign-in only. Public by design; never put the service-role key here |
| `APP_ORIGIN` | server | Public HTTPS origin of the PWA (join and check-in QR URLs). `http://` is accepted only for localhost |
| `TRUSTED_PROXY_HOPS` | server | Number of trusted proxies in front of the app (default 0 = socket peer). Sets `clientAddress` (below, M-CLIENT-ADDRESS) |
| `PORT`, `HOST`, `METRICS_PORT`, `METRICS_HOST` | server | Defaults `8080`, `0.0.0.0`, `9464`, `127.0.0.1`. Keep the metrics listener off the public network |

Deployment contracts that the code cannot enforce for you:

- **`clientAddress`**: every API's `clientAddress(req)` must return the real
  client address as set by *your* trusted proxy (e.g. the right-most
  `X-Forwarded-For` entry your edge appends). The default is the socket peer,
  which is wrong behind a proxy. When it returns nothing, requests fail closed
  with `500 client_address_unavailable`. `npm start` wires this from
  `TRUSTED_PROXY_HOPS`: with `N` proxies it takes the `N`-th entry from the
  right of `X-Forwarded-For`, so entries a client adds on the left are
  ignored. Each proxy must **append** to the header, not pass a client value
  through.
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
// the reception SSE route is a node:http handler: same request id + http.request contract
const stream = instrumentStream(accessApi.streamHandler(feed), obs, { route: RECEPTION_STREAM_ROUTE });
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
  operators. **A dump taken before an erasure still holds that person's
  data until the dump expires.** This is why every restore must replay the
  erasure ledger (step 3 below) before service resumes.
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
   The schema digest also covers constraints (the unique keys behind
   idempotency and the race fixes), indexes and column-level grants.
4. It proves the restored `audit_events` and `reception_events` are still
   append-only, and that pilot metrics match.
5. It proves that **an erasure made after the dump survives the restore**:
   - it erases a rehearsal member on the source, through the ledger;
   - it shows the restored older copy still has that member's name,
     membership and device, and that a desk scan there would be granted;
   - it replays the ledger into the restored copy;
   - it requires `erasures verify` to report 0 failures, and a desk scan by
     that member to be denied.

It prints `dump_bytes`, `dump_ms`, `restore_ms` and the `erasure_replay`
evidence.

**Production restore runbook:**

1. Declare an incident (§9, SEV-1 if members cannot check in). Pause writers
   by stopping the API deployment, so the desk falls back to the manual list
   (receptionist runbook §6). **Writers stay stopped until step 3 passes.**
2. Pick the dump or PITR target. Restore into a **new** database:
   `createdb gymplus_restore && pg_restore --exit-on-error -d gymplus_restore <dump>`.
   On hosted Supabase, use the dashboard restore or PITR into a new project
   instead.
3. **Re-apply every erasure (mandatory, before anything can write or read
   member data).** The restored database predates some erasures, so those
   people's names, phones, devices and active memberships are back, and with
   them their access. Any `privacy.member_erased` audit rows written after
   the restore point are gone too. Do not rely on them. Use the
   off-database ledger:
   1. Make sure the ledger (`OPS_ERASURE_LEDGER`) holds every erasure ticket
      closed in the tracker. If the tracker has a ticket the ledger lacks
      (an erasure done outside the CLI), append it with
      `npm run ops -- erase --user <uuid> --ref <ticket> --confirm` against
      the restored database. That both records it and applies it.
   2. Run
      `OPS_DATABASE_URL=<restored db> npm run ops -- erasures replay --confirm`.
      It re-runs the erasure for every ledger entry (idempotent) and then
      verifies them.
   3. Run `OPS_DATABASE_URL=<restored db> npm run ops -- erasures verify`.
      **It must exit 0**, with `holding` equal to `checked`. Exit 1 lists the
      tickets whose data or access is still present. Fix those and run it
      again. Do not continue to step 4 while it fails.
   4. Re-do the Auth-identity step (§7 step 4) for any ticket closed after
      the restore point, if the Auth project was restored as well.
4. Verify on the restored database:
   - the §3 post-deploy queries;
   - `select count(*) from public.audit_events` against the last known
     figure;
   - the append-only trigger still blocks updates: run
     `begin; update public.audit_events set action = 'x.y' where id = (select id from public.audit_events limit 1); rollback;`
     and expect the error `audit_events is append-only`;
   - `npm run ops -- metrics --gym <slug>` against yesterday's figures.
5. Point the API at the restored database, start it, and run a test check-in
   at the desk.
6. Record what was lost between the restore point and the incident. Workout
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
| Database dumps | 30 days | backup tooling. A dump keeps an erased person's data until it expires; every restore replays the erasure ledger (§6 step 3) |
| Erasure ledger (`OPS_ERASURE_LEDGER`) and `private.erasure_tombstones` | as long as any backup older than the newest erasure can still be restored, and at least as long as the ticket tracker | never deleted by the app; holds auth uuids and ticket refs only |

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
   `OPS_DATABASE_URL=… OPS_ERASURE_LEDGER=… npm run ops -- erase --user <uuid> --ref DPR-2027-004 --confirm`.
   It first appends `{user_id, request_ref, recorded_at}` to the
   off-database erasure ledger (fsynced). If that write fails, nothing is
   erased and the command exits 1. Then, in one transaction, it:
   - takes the per-member lock it shares with joins and records a tombstone
     (`private.erasure_tombstones`);
   - ends every membership, so access stops at once;
   - cancels live plans, revokes devices, clears device labels and deletes
     pairing codes;
   - clears the profile name and phone;
   - blanks the person's name on past receptionist-feed rows;
   - writes one `privacy.member_erased` audit row per gym.

   It prints counts only.

   **Concurrent joins.** Erasure and `POST /api/join` take the same per-member
   advisory lock (`private.lock_member`), so one of them always waits for the
   other:
   - If a join was mid-way when the erasure started, the erasure waits for
     it to commit, then ends that new membership too.
   - If the erasure got the lock first, the join waits, sees the tombstone
     and is refused with `403 account_erased`.
   - The tombstone also refuses any later join by the same account, to any
     gym.
   - `tests/api/w5-concurrency.test.ts` covers both orders and a 20-round
     race.

   Confirm with `npm run ops -- erasures verify`. It checks every ledger
   entry against the live database.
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
- [ ] **[PWA]** Every screen's footer shows *About & source* and *Source*;
      the Workout screen shows the catalogue attribution; About shows
      `source.modified_source_url` at the deployed commit and the upstream
      pin from `THIRD_PARTY_NOTICES.md`. (Manual, M-ATTRIB.)

## 11. Post-pilot follow-ups (tracked, deliberately not in W5)

1. **W3 PWA shell and flush triggers**: **built** (`src/web/`, §12). It opens
   `IdbOutboxStore` per signed-in user, flushes on `online`, app start, a 60 s
   timer and after sign-in, and requests `navigator.storage.persist()`.
   Still to do on real phones: M-OFFLINE and M-OUTBOX-TRIGGERS.
2. HTTP entrypoint: **built** (`npm start`, §12): all APIs behind
   `instrumentApi`, the SSE stream behind `instrumentStream`, `clientAddress`
   from `TRUSTED_PROXY_HOPS`, and `/metrics` on a loopback-only listener.
   Still to do: the deployment itself, log shipping and alerts (M-OBS-WIRING).
3. Revoke W1's direct `device_registrations` INSERT grant once the PWA is the
   only client (ADR 0002/0005).
4. Upgrade the device credential to a public-key digest with signed
   challenges (ADR 0004).
5. Schedule `npm run ops -- purge` (host cron, or pg_cron like P1) and
   automate the monthly restore drill.

## 12. Running the app (PWA and HTTP entrypoint)

One Node process serves everything; there is no build step. Node strips the
TypeScript types of `src/web/**` and `src/domain/**` (client-safe by lint rule)
and serves them as ES modules. Nothing under `src/server/**` is ever served
(`tests/api/http-entrypoint.test.ts`).

| Path | What |
| --- | --- |
| `/`, `/join`, `/check-in`, `/reception`, `/about` | The PWA shell (strict CSP, no inline script) |
| `/app/web/*.ts`, `/app/domain/*.ts`, `/sw.js`, `/vendor/qrcode.mjs`, `/app.css`, `/manifest.webmanifest` | Client modules, service worker, QR encoder (MIT), styles |
| `/config.json` | Public values only: Supabase URL and anon key |
| `/api/*` | W2/W3/W4 APIs behind `instrumentApi`; `GET /api/reception/stream` behind `instrumentStream` |
| `METRICS_HOST:METRICS_PORT` `/metrics`, `/healthz` | **Separate listener**, loopback by default (M-OBS-WIRING) |

The member opens a join or check-in QR with the phone camera; the token or
challenge travels in the URL fragment, is read once and removed from the
address bar. The reception tablet is the same app: a staff account on a
trusted device sees *Reception*, *Pending devices* and (owner/admin) *Join QR*.

### Local run (no Supabase needed)

```sh
npm ci
npm run dev      # PORT=8080 by default
```

`npm run dev` creates a fresh `gymplus_dev` database (docker
`postgres:16-alpine`, or the `$DATABASE_URL` server) with the migrations, the
fixture and the rehearsal seed, starts the real app with a two-exercise static
catalogue, and prints sign-in links for three rehearsal identities: the R1
owner (use as the reception tablet), Nora, an R1 member with a plan and no
device yet, and a fresh sign-up with no gym. The other rehearsal identities
own seeded device secrets that a browser cannot (and must not be able to)
import, so in a browser they would only show *device pending*. Open each link in its own browser profile (one profile = one phone).
Auth is a random per-run signing key standing in for Supabase, so the SMS/email
sign-in form does not work locally, and nothing done with `npm run dev`
counts towards any M-* check. Ctrl-C stops the server and the container.

### Pilot deployment on the real Supabase project (manual, M-* pending)

1. Deploy the database (§3) and record M-DEPLOY.
2. In Supabase Auth: enable phone (SMS provider) and/or email one-time codes;
   set the Site URL to `APP_ORIGIN`. Prefer asymmetric JWT signing keys, then
   leave `SUPABASE_JWT_SECRET` unset (M-SECRETS).
3. Run the openGym fork service (§10) and set `OPENGYM_FORK_URL` to it.
4. On the app host (Node ≥ 22.18, `npm ci --omit=dev`), set:

   ```sh
   GYMPLUS_DATABASE_URL=postgres://...      # direct/session connection, see §2
   SUPABASE_URL=https://<ref>.supabase.co
   SUPABASE_ANON_KEY=<anon key>             # public
   GYMPLUS_PASS_KEY=<>= 32 random chars>    # server only
   APP_ORIGIN=https://<pilot domain>
   TRUSTED_PROXY_HOPS=1                     # one TLS proxy that appends X-Forwarded-For
   OPENGYM_FORK_URL=http://opengym.internal:8080
   npm start
   ```

   `npm start` fails fast on a missing value. Put it behind an HTTPS proxy
   (service workers, WebCrypto and camera links need HTTPS) that appends
   `X-Forwarded-For` and keeps `/api/reception/stream` unbuffered with a read
   timeout above 1 hour (or let the tablet reconnect). Logs are JSON lines on
   stdout: ship them (M-OBS-WIRING). Scrape `/metrics` from the private
   network only.
5. Check M-CLIENT-ADDRESS: from a phone on mobile data, run 31 directory
   searches within a minute (`directory_ip`: 30 per 60 s); the 31st gets
   `429`, while a phone on a different network is still answered.
6. Owner: sign in, *Device* → *Register this phone* on the reception tablet,
   *Reception* → create/choose the desk, *Join QR* → print the poster.
7. Run the release-gate manual checks in order: M-THEME, M-ATTRIB, M-OFFLINE,
   M-OUTBOX-TRIGGERS, M-PILOT-JOURNEY, then the receptionist rehearsal
   (M-REHEARSAL, receptionist runbook §9): the laptop part on `npm run dev`,
   the QR and check-in part on a staging deployment with real test accounts
   (the rehearsal seed's identities cannot receive sign-in codes, and the
   seed never goes to production). Record each date and sign-off in the gate.

