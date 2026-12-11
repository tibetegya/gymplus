# openGym source, licence and media boundary

Status: **binding for all Gymplus units** (introduced in W1, consumed by W3 and W5).

## 1. Pinned upstream

| Field | Value |
| --- | --- |
| Repository | [`DuarteSantos8/openGym`](https://github.com/DuarteSantos8/openGym) |
| Release | `v1.4.6` |
| Commit | `97f0c91925106f505838e22e7cdc9ce49a323deb` (2026-11-30) |
| Code licence | GNU Affero General Public License v3.0 (`AGPL-3.0-only`), plus the upstream app-store additional permission (AGPL §7) |
| Machine-readable pin | [`opengym.pin.json`](opengym.pin.json) |

Any change to the pin needs a PR that updates `opengym.pin.json`, this file and
`THIRD_PARTY_NOTICES.md` together and re-reads the upstream `LICENSE` and
`NOTICE.md` at the new commit. `tests/unit/repo-boundaries.test.ts` fails if the
three disagree.

No openGym code is vendored in this repository. W3 integrates it **over REST
only**: `src/server/workouts/opengym-adapter.ts` consumes the fork's
`/gymplus/v1/meta` and `/gymplus/v1/exercises` endpoints, refuses to serve a
catalogue unless the fork reports exactly the pinned upstream commit, and
`OPENGYM_PIN` in `src/domain/exercise-catalog.ts` must equal
`opengym.pin.json` (tested). See
[ADR 0003](../adr/0003-w3-workouts-media-offline-sync.md).

## 2. What lives on which side

```
┌─────────────────────────────── Gymplus proprietary core (this repo) ───────────────────────────────┐
│ tenancy, gym_memberships, roles, subscriptions/entitlements, transactions, devices, audit, RLS,     │
│ billing / Mobile Money, QR access control, owner analytics, n8n workflows, lead pipeline            │
└───────────────────────────────▲─────────────────────────────────────────────────────────────────────┘
                                │ REST + short-lived, tenant-scoped JWT (no shared code, no shared DB role)
┌───────────────────────────────┴──────── AGPL-3.0 module (separate, public repository) ─────────────┐
│ openGym fork @ 97f0c919…: workout engine, workout UI, exercise *text* catalogue                     │
│ Modifications published under AGPL-3.0 with source offered to every network user (AGPL §13)        │
└─────────────────────────────────────────────────────────────────────────────────────────────────────┘
          Exercise MEDIA is a third, separately licensed asset class — see §3.
```

Rules:

1. **No AGPL code in this repository.** Do not copy, vendor, import or
   transpile openGym source (including snippets) into the proprietary core.
   The fork lives in its own public repository under AGPL-3.0:
   https://github.com/tibetegya/opengym-gymplus.
2. **Communicate over a narrow API only.** The fork talks to Gymplus over
   documented REST endpoints with scoped JWTs. It never receives the
   service-role key, never connects to the Gymplus database with a privileged
   role, and never embeds tenancy, billing or access-control logic.
3. **AGPL §13 obligation.** Any modified openGym served to members must offer
   its complete corresponding source (e.g. a "Source" link in the workout UI
   pointing at the public fork at the deployed commit).
4. **Keep upstream notices.** The fork keeps upstream `LICENSE`, `NOTICE.md`
   (including the app-store exception) and copyright lines intact.

## 3. Exercise media is NOT covered by the code licence

Upstream `NOTICE.md` at the pinned commit states that the stills and
animations in `catalogue/media/` are © Aliaksandr Makatserchyk, **Gym visual**
(gymvisual.com), licensed to openGym only, **not** under AGPL, and that a
commercial fork or any other use needs its own licence from gymvisual.com. It
also forbids hotlinking/extracting them and using them to train or prompt AI.

Therefore Gymplus:

- **must not** ship, hotlink, extract, re-host or resize openGym's
  `catalogue/media/` files (the W3 fork must strip or replace them);
- **must** serve only media listed in
  [`exercise-media-inventory.json`](exercise-media-inventory.json) with
  `commercial_use_approved: true` (custom-recorded, commissioned, or licensed
  directly from the rights holder, e.g. a commercial Gym visual licence held by
  Gymplus itself);
- hosts approved media in its own storage (Cloudflare R2 per the PRD).

### Media inventory contract

`docs/licensing/exercise-media-inventory.json` is validated by
`src/domain/media-inventory.ts` (`validateMediaInventory`) in CI. Each entry:

| Field | Meaning |
| --- | --- |
| `id` | Stable asset id (unique) |
| `exercise_ref` | Exercise identifier the asset illustrates |
| `uri` | Storage location (e.g. `r2://…`) |
| `sha256` | Content hash of the exact file shipped |
| `source` | `custom_recorded` \| `commissioned` \| `licensed_third_party` \| `public_domain` |
| `creator` | Author / rights holder |
| `license` | SPDX id or `LicenseRef-…` |
| `license_ref` | Contract / licence URL or internal reference |
| `commercial_use_approved` | Must be `true` to ship |
| `attribution` | Required text when `source` is `licensed_third_party` |
| `approved_by`, `approved_on` | Who approved it and when (YYYY-MM-DD) |

Entries whose origin mentions Gym visual or openGym's `catalogue/media/` are
rejected unless that wording is removed by an explicit, reviewed change to the
validator backed by a Gymplus-held licence. The inventory is empty — no
media ships yet.

### W3 enforcement (approved media path and placeholder)

- The catalogue adapter maps **text fields only**. Every upstream media
  field (`media`, `images`, `gifUrl`, …) is dropped, and free text containing
  a URL, a `catalogue/media/` path or "Gym visual" is dropped.
- Media reaches members only through an `ExerciseMediaProvider`. The shipped
  one, `createInventoryMediaProvider`, is built from this inventory, refuses
  the whole inventory if any entry fails validation, and passes every URL
  through `assertApprovedMediaUrl`. That check accepts https only and blocks
  gymvisual.com, `catalogue/media/`, openGym and raw GitHub hosts.
- Without an approved asset, an exercise gets the **approved placeholder**
  (`kind: "placeholder"`, `placeholder: "exercise_glyph"`). It has no URL and
  is rendered from Gymplus-owned glyphs bundled in the PWA plus the exercise
  name. While the inventory is empty, every exercise uses it.
- CI fails if any image/video file is committed or if AGPL source appears
  under `src/`, `scripts/` or `supabase/`
  (`tests/unit/exercise-media-boundary.test.ts`).

## 4. Other upstream third-party material (relevant to the W3 fork)

| Material in openGym | Licence | Where it may go |
| --- | --- | --- |
| openGym code, newer catalogue text, descriptions, translations | AGPL-3.0 | AGPL fork only |
| Body-diagram geometry (`frontend/src/lib/body-paths.js`) derived from **MuscleMap** by Melih Colpan | MIT | AGPL fork; keep the MIT notice |
| Exercise text marked `"textSource": "exercisedb"` from **ExerciseDB** v1 (AscendAPI) via `hasaneyldrm/exercises-dataset` | MIT | AGPL fork; keep the MIT notice |
| Exercise stills/animations (`catalogue/media/`) by Gym visual | Proprietary, openGym-only | **Nowhere in Gymplus** |

## 5. Required attribution

The proprietary product's "About / Open source" screen and
`THIRD_PARTY_NOTICES.md` must carry:

> Workout tracking is powered by a modified version of openGym — Copyright (C)
> 2026 Duarte Santos — licensed under the GNU AGPL v3.0. Source:
> https://github.com/DuarteSantos8/openGym (upstream v1.4.6, commit
> 97f0c91925106f505838e22e7cdc9ce49a323deb) and our modified source at
> https://github.com/tibetegya/opengym-gymplus.

### Published fork (owner decision, 2026-12-11)

| Field | Value |
| --- | --- |
| Canonical URL | https://github.com/tibetegya/opengym-gymplus |
| Licence | AGPL-3.0-only, with upstream `LICENSE`, `NOTICE.md` and copyright lines unchanged |
| First published commit | `a492f366c70ff8e89766659c4df5b5fa3396144e` |
| Base | The upstream tree at `97f0c919…`, imported **without** `catalogue/media/` (Gym visual) and without screenshot/marketing artwork that may depict it. This was a fresh import, not a GitHub fork, so no media blob is in its history either |
| Modifications | `gymplus/` catalogue service (`/gymplus/v1/meta`, `/gymplus/v1/exercises`, text only), `GYMPLUS.md` (provenance and change list), and a modified-version notice in `README.md` |

The fork's `meta` reports `source_url` and `source_commit`. The adapter
refuses to serve a catalogue unless `source_url` is exactly the canonical
URL above (`OPENGYM_FORK` in `src/domain/exercise-catalog.ts`, which is
tested against `opengym.pin.json`). Every catalogue response carries the URL
and the deployed commit as `source.modified_source_url` /
`source.modified_source_commit` for the in-app "Source" link.

plus any attribution required by entries in the media inventory.
