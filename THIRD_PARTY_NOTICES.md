# Third-party notices

## openGym (AGPL-3.0) — integrated as a separate module, not vendored here

Workout tracking is powered by a modified version of **openGym** — Copyright (C)
2026 Duarte Santos — licensed under the GNU Affero General Public License v3.0.

- Upstream: https://github.com/DuarteSantos8/openGym
- Pinned release: v1.4.6, commit `97f0c91925106f505838e22e7cdc9ce49a323deb`
- Modified source: public AGPL fork. Its URL and commit are served at runtime
  by the fork (`/gymplus/v1/meta`) and shown on the catalogue/About screen
  (`source.modified_source_url`); record the URL here when the owner publishes
  the fork (pre-launch).
- Integration: REST only (`src/server/workouts/opengym-adapter.ts`); no openGym
  code in this repository. Exercise text keeps its licence per entry
  (`text_license`: AGPL-3.0-only, or MIT for ExerciseDB-derived text).

openGym's exercise media (Gym visual) is **not** used by Gymplus; exercises
show approved inventory media or a Gymplus-owned placeholder. See
[docs/licensing/OPENGYM_BOUNDARY.md](docs/licensing/OPENGYM_BOUNDARY.md).

## npm dependencies

Runtime: `pg` (MIT). Development: TypeScript (Apache-2.0), ESLint and
typescript-eslint (MIT). Full licence texts ship with each package under
`node_modules/`.
