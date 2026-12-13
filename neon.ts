// Neon project aged-base-68131575 (aws-eu-central-1, Lakebase Postgres 16): the
// services every branch must have (ADR 0006). Apply with `neon deploy` on a
// branch you have checked out with `--no-env-pull`; review `neon config plan`
// first. Deliberately absent:
//   * dataApi: no PostgREST surface. The server queries Postgres directly (pg)
//     and RLS runs under SET ROLE; enabling the Data API would expose tables to
//     browsers through Neon's own `authenticated` role (ADR 0006 §7).
//   * preview.realtime: the reception feed is LISTEN/NOTIFY + SSE (W4).
//   * functions / buckets: the app server runs where it runs today.
import { defineConfig } from '@neon/config/v1';

export default defineConfig({
  auth: true,
});
