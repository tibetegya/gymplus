# Neon production cutover: preparation runbook and go/no-go checklist

> **Status: PREPARATION ONLY. Production cutover: BLOCKED. Pilot go-live: BLOCKED.**
> Nothing in this document has been executed against production. Executing
> §5 needs the owner's written approval for that window. The release gate
> ([PHASE1_RELEASE_GATE.md](../release/PHASE1_RELEASE_GATE.md)) stays BLOCKED
> until every gate below is evidenced and every M-* row there is signed.

This turns ADR 0006 §9 and the `M-NEON-AUTH` / `M-NEON-CUTOVER` rows into an
ordered plan. Each step names an owner, the evidence to file, and what stops
the cutover. It adds no new M-* rows. The gates G0–G8 below are evidence
*for* the existing rows.

Sources: [ADR 0006](../adr/0006-supabase-to-neon-migration.md) (decisions and why),
[OPERATIONS.md](OPERATIONS.md) §2 (env), §3 (deploy), §5 (observability), §6 (backup/restore),
§7 (erasure), §12 (deployment), and the
[receptionist runbook](RECEPTIONIST_PILOT_RUNBOOK.md) §9 (rehearsal).

## 1. Two separate phases

| | Safe preparation (§4) | Live cutover (§5) |
| --- | --- | --- |
| Who may start it | Any maintainer | Only after the owner (`tibetegya`) approves a dated window in writing (gate G3) |
| Touches production | **No.** Reading docs, running the env-only preflight, and rehearsing on a dev or child branch | **Yes.** Production Neon Auth/SMTP settings, role creation, migrations, deploy, DNS, secret removal |
| Reversible | Fully | Only through the rollback checkpoints RC1–RC5 in §6 |

The following happen **only in §5**, never during preparation: changing
production Neon Auth settings, activating custom SMTP, creating `gymplus_app`,
asking users to sign in again or migrating users, draining the real outbox,
switching DNS or the deploy, rotating or removing secrets, and any destructive
data operation.

## 2. Placeholders and inputs (owner fills in; never commit real values)

Record the non-secret values in the evidence log (§8). Secrets go only into the
deploy platform's secret store. `npm run neon:cutover-preflight` checks every
variable in the right-hand column and prints names only, never values.

| Placeholder | Meaning | Provided by | Preflight variable |
| --- | --- | --- | --- |
| `<PROD_NEON_PROJECT_ID>` | Production Neon project (ADR 0006 names `aged-base-68131575`; confirm it is the production project, not only the dev one) | Owner | `CUTOVER_NEON_PROJECT_ID` |
| `<PROD_NEON_BRANCH>` | Production branch (ADR 0006 §9 assumes `main`) | Owner | `CUTOVER_NEON_BRANCH` |
| `<APP_ORIGIN>` | Public HTTPS origin of the PWA, e.g. `https://<pilot domain>` | Owner + DNS admin | `APP_ORIGIN` |
| `<NEON_AUTH_BASE_URL>` | Production branch's Managed Neon Auth URL (`https://ep-<endpoint>.neonauth.<region>.aws.neon.tech/neondb/auth`) | Engineer on deploy | `NEON_AUTH_BASE_URL` |
| `<GYMPLUS_DATABASE_URL>` | **Direct** (not `-pooler`) endpoint, login `gymplus_app`, `sslmode=require`. Secret | Engineer on deploy | `GYMPLUS_DATABASE_URL` |
| `<SMTP_PROVIDER>` | Custom SMTP provider name (non-secret) | Owner | `CUTOVER_SMTP_PROVIDER` |
| `<SMTP_SENDER>` | From-address on a domain you control (not `@mail.myneon.app`) | Owner + DNS admin | `CUTOVER_SMTP_SENDER` |
| `<SIGNIN_DECISION>` | ADR 0006 §5 choice: `email-only`, `email-then-linked-phone`, `self-managed-better-auth` | Owner (G0) | `CUTOVER_SIGNIN_DECISION` |
| `<SUPABASE_DATA>` | `discard` (no pilot data worth keeping) or `migrate` (§7.2) | Owner | `CUTOVER_SUPABASE_DATA` |
| `<PILOT_PERFORMERS>` | Named people: engineer on deploy, pilot gym manager, receptionist, test members | Owner | `CUTOVER_PILOT_PERFORMERS` (comma-separated, ≥ 2) |
| `<PASS_KEY>` | `GYMPLUS_PASS_KEY`, ≥ 32 random characters. Secret | Engineer on deploy | `GYMPLUS_PASS_KEY` |
| `<ERASURE_LEDGER_PATH>` | Off-database erasure ledger path (OPERATIONS §2) | Engineer on deploy | `OPS_ERASURE_LEDGER` |
| `<RESTORE_POINT>` | Production branch LSN and ISO timestamp taken at RC1 | Engineer on deploy (in §5) | not preflight (recorded live) |
| `<CUTOVER_WINDOW>` | Dated window approved by the owner | Owner (G3) | not preflight |

The preflight fails closed. It fails when a variable is missing or still holds
a template value (`<…>`, `replace-with`, `example.`, `.invalid`, `TODO`,
`pending`), when any variable whose name contains `SUPABASE` in any case or
with any prefix (`SUPABASE_*`, `NEXT_PUBLIC_SUPABASE_*`, `VITE_SUPABASE_*`, …;
only `CUTOVER_SUPABASE_DATA` is exempt) is present, even if empty, and for
shape errors: a non-https origin, or one on localhost, an IP address or a
reserved name (`.localhost`, `.local`, `.test`, `.internal`, …), a
`-pooler` host, a login role other than `gymplus_app`, any `sslmode` value
other than `require`/`verify-ca`/`verify-full` (every duplicate is checked) or `ssl=false`,
the shared Neon sender, a pass key under 32 characters, or a sign-in decision
other than `email-only` (the other two need their own implementation PR first).
It reads the environment only: no network, no database, no writes.

## 3. Owners

| Role | Person | Accountable for |
| --- | --- | --- |
| Accountable owner | `tibetegya` | Every go/no-go decision, G0, G3, and every M-* sign-off |
| Engineer on deploy | `<ENGINEER>` | G1, G2, G4–G7, rollback execution |
| Product owner | `tibetegya` (or `<DELEGATE>`) | G0 sign-in decision, member re-authentication comms |
| DNS / mail admin | `<DNS_ADMIN>` | SMTP domain records (SPF, DKIM, DMARC), the `APP_ORIGIN` DNS record |
| Pilot gym manager | `<GYM_MANAGER>` | Outbox drain on members' phones, M-REHEARSAL, M-PILOT-JOURNEY |
| Receptionist | `<RECEPTIONIST>` | Desk checks during G8 |

## 4. Safe preparation (allowed now, no production writes)

| # | Step | Owner | Evidence |
| --- | --- | --- | --- |
| P1 | Read ADR 0006 §5 and §9 and this runbook; open the evidence log (§8) as a private ticket | Engineer | Ticket link |
| P2 | Owner records the sign-in decision (G0, §7.5). Until it is `email-only`, or a follow-up PR implements another option, stop here | Owner | Decision + date in M-NEON-AUTH |
| P3 | Choose the SMTP provider and sender domain; **draft** (do not publish) the SPF/DKIM/DMARC records the provider asks for | Owner + DNS admin | Provider name, draft records (no credentials) |
| P4 | Confirm every pilot member has a reachable email address (needed for email-only sign-in) | Gym manager | Count of members with and without email (no addresses in the ticket) |
| P5 | Rehearse §5 steps C2–C5 end to end on a **child branch of a dev branch** (never production): Neon Auth enabled, `NEON_SMOKE_APPLY=1 npm run neon:smoke`, then `db/ops/gymplus_app_role.sql`, then `npm start` as `gymplus_app` | Engineer | `neon:smoke` output ("ledger complete"), role self-check passed, app health |
| P6 | Restore drill (M-BACKUP): OPERATIONS §6 production procedure into a scratch branch, including `erasures replay` and `erasures verify` exit 0 | Engineer | Timings vs RPO/RTO, verify output |
| P7 | Inject the production inputs into the deploy secret store's **staged** environment (not live) and run `npm run neon:cutover-preflight` | Engineer | Preflight output, all `ok` (G1) |
| P8 | Draft member comms: "sign in again with your email code on <date>; open the app before <date> so pending workouts sync" | Product owner | Draft text |
| P9 | Confirm dashboards and alerts from OPERATIONS §5 exist for the new deployment (M-OBS-WIRING) | Engineer | Screenshot/links |

## 5. Live cutover sequence (owner-approved window only; NOT executed)

Run in order. Each step names the gate it requires and the rollback checkpoint
(RC) it creates. Any no-go answer stops the sequence at that point; follow §6.

| # | Step | Requires | Owner | Evidence | Rollback checkpoint |
| --- | --- | --- | --- | --- | --- |
| C1 | Announce the window; members open the app online so their outboxes flush on the **old** build (§7.3) | G3 | Product owner, gym manager | Announcement sent; drain log started | none (nothing changed) |
| C2 | Record the production branch restore point (`neon branches get <PROD_NEON_BRANCH>` LSN + ISO time) and take a `pg_dump -Fc` (OPERATIONS §6) | G2 | Engineer | `<RESTORE_POINT>`, dump size and checksum | **RC1** |
| C3 | Neon Auth on production: enable on the branch, custom SMTP, trusted domain `<APP_ORIGIN>`, localhost disabled, **email/password disabled**, Data API off (§7.1) | G0, G3 | Engineer | `neon neon-auth config email-password get` shows Enabled false; test code email received from `<SMTP_SENDER>` | **RC2** |
| C4 | Child branch of production → `NEON_SMOKE_APPLY=1 npm run neon:smoke` → review `neon diff` → apply `db/migrations/*.sql` to production as `neondb_owner` (OPERATIONS §3) → `npm run neon:smoke` on production says "ledger complete" | G4 | Engineer | Both smoke outputs, diff reviewed, §3 catalog queries | **RC3** |
| C5 | Check `show server_version_num` is ≥ 160000, then create `gymplus_app` as `neondb_owner` with `db/ops/gymplus_app_role.sql` (its precheck refuses PG < 16 or a runner without ADMIN on the request roles), set its password with `\password`, store the direct URL as `GYMPLUS_DATABASE_URL` (§7.2) | G4 | Engineer | Script self-check passed (no exception) | RC3 |
| C6 | Outbox drain verified (§7.3), then Supabase data decision executed (§7.4) | G5 | Gym manager, engineer | Drain log complete; discard noted or id map reviewed | RC3 |
| C7 | Remove every `SUPABASE_*` from the deploy environment, then set the Neon values (§7.6); run `npm run neon:cutover-preflight` against the live environment | G6 | Engineer | Preflight all `ok` | **RC4** |
| C8 | Deploy the release commit, then switch DNS for `<APP_ORIGIN>` | G6 | Engineer, DNS admin | Deploy id, `/config.json` shows the Neon Auth URL | **RC5** |
| C9 | Staged pilot verification (§7.7): engineer, then manager and receptionist, then real members | G7, G8 | Performers | Each M-* row dated and signed | n/a (go/no-go) |

## 6. Go/no-go gates and rollback

| Gate | Go when (all true) | Evidence | No-go / rollback |
| --- | --- | --- | --- |
| **G0** Sign-in decision | Owner chose an ADR 0006 §5 option in writing; if not `email-only`, its implementation PR is merged and verified | M-NEON-AUTH decision + date | Stop. No production change |
| **G1** Inputs | `npm run neon:cutover-preflight` exits 0 on the staged environment | Preflight output | Stop. Fix inputs |
| **G2** Backup | Restore drill passed (P6); RPO/RTO accepted; erasure ledger present and backed up | M-BACKUP evidence | Stop |
| **G3** Owner approval | Owner approves a dated `<CUTOVER_WINDOW>` after G0–G2, with performers named | Written approval in the ticket | Stop |
| **G4** Database | Child-branch smoke and production smoke both say "ledger complete"; §3 catalog queries match; role self-check passed | Smoke outputs | Restore to **RC1**: `neon branches restore <PROD_NEON_BRANCH> ^self@<RESTORE_POINT> --preserve-under-name <PROD_NEON_BRANCH>_pre_rollback_<YYYYMMDD>` (the flag is mandatory for `^self` and keeps the pre-rollback state as that backup branch); old build keeps serving |
| **G5** Identity and outbox | Outbox drain log complete (§7.3); Supabase data discarded by decision or migrated with a reviewed id map whose fingerprint checks pass | Drain log, id-map review | Do not switch DNS. Old build keeps serving; undo a migration by restoring to **RC3** |
| **G6** Switch | No `SUPABASE_*` left; preflight `ok` on live env; deploy healthy; `/config.json` correct | Preflight output, deploy id | **RC4/RC5**: point DNS back at the old deployment. The old build still has its own environment, so do not delete it until G8 |
| **G7** Auth on real phones | M-NEON-AUTH steps pass on the pilot's Android and iOS phones (email code, reload, > 15 min refresh, sign-out) | M-NEON-AUTH row | **RC5** rollback if sign-in fails for members; fallback design is the same-origin `/api/auth/*` proxy (ADR 0006 §4), a separate PR |
| **G8** Pilot | Every M-* row in the release gate executed and signed | Release gate rows | Stays BLOCKED; members use the paper fallback list (receptionist runbook §6) |

**Rollback criteria (any one triggers rollback to the last checkpoint):**
migration or smoke failure; `register_identity` refusing verified test users;
no code email within 5 minutes from `<SMTP_SENDER>`; desk check-in failing for
the test member; the reception SSE feed not delivering (M-REALTIME); any
cross-tenant read in the post-deploy checks; any OPERATIONS §5 alert (server
errors, check-in p90 above 2 s, challenge expiry, sync failures) firing within
the first hour after the switch.

**Rollback checkpoints:**

- **RC1**: production branch LSN/time and the `pg_dump` from C2. Prefer a new branch
  at that point, then restore `main` only after verification (OPERATIONS §6).
  Replay the erasure ledger and re-do Neon Auth identity deletions on every restore.
- **RC2**: Neon Auth settings recorded before C3. Revert by re-running the same `neon neon-auth`
  commands with the recorded values. Neon Auth users live in the database, so
  RC1 covers them.
- **RC3**: production schema after C4/C5. No down-migrations: restore to RC1.
- **RC4**: the old deployment's environment is untouched (C7 edits only the new one).
- **RC5**: previous DNS record and TTL recorded before the switch. Lower the TTL a day ahead.

## 7. Topic details

### 7.1 Managed Neon Auth and custom SMTP prerequisites

- Neon Auth enabled on `<PROD_NEON_BRANCH>`: `neon neon-auth enable --branch <PROD_NEON_BRANCH>`.
  The baseline migration refuses to run without it.
- Custom SMTP: `<SMTP_PROVIDER>`, sender `<SMTP_SENDER>`, with the domain's SPF,
  DKIM and DMARC published (P3 drafts, C3 publishes). The shared
  `auth@mail.myneon.app` sender is for development only. SMTP credentials go
  only into the Neon console or CLI prompt, never into this repo or the ticket.
- Trusted domain `<APP_ORIGIN>` added; localhost disabled; email OTP sign-up
  enabled; **email/password sign-in disabled** (ADR 0006 §3, pre-hijacking);
  Data API left off.
- Verify: `neon:smoke` prints no WARN, and one test sign-in by email code works from `<APP_ORIGIN>`.

### 7.2 `gymplus_app` role and grants

`db/ops/gymplus_app_role.sql` creates a LOGIN role that holds `anon`,
`authenticated` and `service_role` with **SET true, INHERIT false, no ADMIN**.
It has no privileges of its own. Every request must `set local role`
(`src/server/db-context.ts`), so RLS applies. It also grants `CONNECT` on the
current database, then self-checks: the script raises an error, and the
transaction rolls back, if the role has SUPERUSER, CREATEROLE, CREATEDB,
BYPASSRLS or REPLICATION, or any other membership. It refuses to run if the
role already exists. `tests/db/gymplus-app-role.test.ts` runs it in a
rolled-back transaction. Keep `neondb_owner` for migrations only.

"Least privilege" means **no privileges of its own**, not "cannot bypass RLS".
`service_role` has BYPASSRLS by design (ops and server service paths), and
`gymplus_app` can `set role service_role`. Anyone holding the
`GYMPLUS_DATABASE_URL` password can therefore read across tenants. Guard it
like the owner password: server-only, never logged, rotated by the owner. The
self-check also refuses if `anon` or `authenticated` has BYPASSRLS. The script
needs PostgreSQL ≥ 16 (`WITH INHERIT FALSE, SET TRUE`) and a runner with ADMIN
on the three request roles: `neondb_owner` gets that by creating them in the
baseline migration. A precheck refuses either gap before anything is created.
CI runs it as a superuser, so P5 rehearses it as `neondb_owner` on a Neon dev
child branch.

### 7.3 Outbox drain and verification

The offline outbox is keyed by user id (ADR 0006 §9 step 6). Entries queued
under a Supabase id cannot sync under the new Neon Auth id, so drain them on
the **old** build before DNS changes. If no Supabase-era build was ever used
by members (expected: pilot go-live never happened), the drain reduces to the
gym manager confirming that in writing, and RC4/RC5 mean taking the new
deployment down instead of pointing back.

1. C1 announcement asks members to open the app online once before `<CUTOVER_WINDOW>`.
2. The gym manager checks each pilot phone: the workout badge shows *synced*, not *pending*.
   Record phone counts only in the drain log, no names.
3. Server side, on the old deployment: `npm run ops -- metrics --gym <slug>` shows workout
   events up to the announcement. Unsynced phones are listed for follow-up.
4. G5 needs the drain log complete. A phone that cannot be drained is accepted
   as data loss by the owner, by name of the gym and count, in writing.

### 7.4 Identity re-authentication (ids and password hashes are not portable)

Supabase Auth user ids are not Neon Auth ids, and Gymplus never stored
passwords, so there is nothing to migrate. **Every member and staff member signs
in again** by email code and gets a new Neon Auth id. Tenant safety follows
from this:

- Memberships are tied to the new id only through `private.register_identity`
  (verified email, no password account) and the normal join/invitation flows.
  No operator copies an old id onto a new one without the reviewed map below.
- `CUTOVER_SUPABASE_DATA=discard` (expected: pilot go-live never happened): start
  clean; staff re-invite members through the app.
- `CUTOVER_SUPABASE_DATA=migrate`: ADR 0006 §9 step 5. Export with
  `pg_dump --data-only`. Build the old-id → new-id map **only after** each person
  signs in once, matched on verified email and recorded by an operator. Rewrite
  FK columns in one reviewed transaction on a **child branch**, run
  `db:verify`-style fingerprint checks and per-gym row counts, then promote.
  Never merge two people into one id, and never map across gyms.
- PWA sessions use a new storage key (`gymplus.session.v2`), so old Supabase
  sessions are ignored and cannot leak.

### 7.5 SMS / phone sign-in: owner-visible product decision

Managed Neon Auth has **no phone-first SMS sign-in** (ADR 0006 §5). The PWA ships
email OTP only and refuses phone numbers. This is a product change for Kampala
members who expected SMS, so the owner records one of:

1. `email-only` for the pilot (P4 confirms every member has email);
2. `email-then-linked-phone` (Phone Number plugin + an SMS webhook + a Uganda SMS provider),
   which needs its own PR;
3. `self-managed-better-auth` with phone sign-up, which needs its own PR and ops plan.

The preflight accepts only `email-only` until one of the others is implemented.
This runbook does not implement SMS.

### 7.6 `SUPABASE_*` detection and removal sequencing

1. Detect: `npm run neon:cutover-preflight` lists every variable name
   containing `SUPABASE` (any case or prefix, even empty; names only).
   `npm start` also refuses to boot while a `SUPABASE_*` or
   `NEXT_PUBLIC_SUPABASE_*` variable is set to a non-empty value
   (`src/server/env.ts`). The preflight is the stricter check, so run it.
2. Remove them from the **new** deployment's environment in C7, before setting the Neon values,
   and re-run the preflight. Leave the old deployment's environment untouched until G8 (RC4).
3. After G8 and the backup/erasure retention window (30 days, OPERATIONS §6):
   remove them from the old environment, rotate/revoke the Supabase keys in
   Supabase, replay any `OPS_ERASURE_LEDGER` entries made under Supabase ids
   (none expected), then decommission the Supabase project (M-NEON-CUTOVER).

### 7.7 Observability and staged pilot verification

- Before C8: logs shipped, `/metrics` internal-only, OPERATIONS §5 alerts live (M-OBS-WIRING).
- Stage 1, engineer only: M-SECRETS, M-DEPLOY, M-CLIENT-ADDRESS, M-REALTIME, M-AGPL, M-ATTRIB.
- Stage 2, manager and receptionist on real devices: M-NEON-AUTH (G7), M-THEME,
  M-OFFLINE, M-OUTBOX-TRIGGERS, M-REHEARSAL.
- Stage 3, one real member: M-PILOT-JOURNEY. Then M-BACKUP, M-RETENTION and
  M-ERASE sign-offs.
- Watch for the first 24 h: sign-in failures, `register_identity` refusals,
  check-in denials by reason, SSE reconnects, 5xx rate. Any rollback criterion
  in §6 means rolling back.

## 8. Evidence log template (copy into the private ticket)

| Gate / step | Performed by | Date | Evidence (link or output; no secrets) | Go / No-go |
| --- | --- | --- | --- | --- |
| G0 | pending | pending | pending | pending |
| G1 | pending | pending | pending | pending |
| G2 | pending | pending | pending | pending |
| G3 | pending | pending | pending | pending |
| G4 | pending | pending | pending | pending |
| G5 | pending | pending | pending | pending |
| G6 | pending | pending | pending | pending |
| G7 | pending | pending | pending | pending |
| G8 | pending | pending | pending | pending |
