# Third-party notices

## openGym (AGPL-3.0) — integrated as a separate module, not vendored here

Workout tracking is powered by a modified version of **openGym** — Copyright (C)
2026 Duarte Santos — licensed under the GNU Affero General Public License v3.0.

- Upstream: https://github.com/DuarteSantos8/openGym
- Pinned release: v1.4.6, commit `97f0c91925106f505838e22e7cdc9ce49a323deb`
- Modified source (AGPL-3.0): https://github.com/tibetegya/opengym-gymplus. The first published commit is
  `a492f366c70ff8e89766659c4df5b5fa3396144e` (2026-12-11). It is the upstream tree without Gym visual media, plus
  the `gymplus/` catalogue service; see `GYMPLUS.md` there. The deployed
  commit is served at runtime (`/gymplus/v1/meta`) and shown with the
  catalogue (`source.modified_source_url` / `source.modified_source_commit`).
- Integration: REST only (`src/server/workouts/opengym-adapter.ts`); no openGym
  code in this repository. Exercise text keeps its licence per entry
  (`text_license`: AGPL-3.0-only, or MIT for ExerciseDB-derived text).

openGym's exercise media (Gym visual) is **not** used by Gymplus; exercises
show approved inventory media or a Gymplus-owned placeholder. See
[docs/licensing/OPENGYM_BOUNDARY.md](docs/licensing/OPENGYM_BOUNDARY.md).

## npm dependencies

Runtime: `pg` (MIT). Development: TypeScript (Apache-2.0), ESLint and
typescript-eslint (MIT), fake-indexeddb (Apache-2.0, tests only), `@neon/config`
(Apache-2.0, reads `neon.ts` for the Neon CLI) with its dependencies `@neon/sdk` (Apache-2.0),
`zod` (MIT) and `jiti` (MIT). Full licence texts ship with each package under
`node_modules/`.

## qrcode-generator (MIT) — npm dependency, served to browsers unmodified

The reception tablet and the join-QR screen draw QR codes with
**qrcode-generator** 2.0.4 — Copyright (c) 2009 Kazuhiko Arase — MIT licence.
https://github.com/kazuhikoarase/qrcode-generator. Served as
`/vendor/qrcode.mjs` from `node_modules`; credited on the app's About screen.
