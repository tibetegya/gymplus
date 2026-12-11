// P1 retention job: deletes expired Google Places cache rows
// (sales.purge_expired_place_cache) as service_role and prints the count.
//
// Use it where pg_cron is unavailable (host cron / CI schedule / deploy hook):
//   LEADS_DATABASE_URL=postgres://... npm run leads:purge
// Exit code 0 on success, 1 on failure (message only, never the URL).
import pg from 'pg';
import { withCaller } from '../src/server/db-context.ts';
import { purgeExpiredPlaceCache } from '../src/server/leads/review.ts';

const url = process.env.LEADS_DATABASE_URL ?? process.env.DATABASE_URL;
if (!url) {
  console.error('LEADS_DATABASE_URL (or DATABASE_URL) is not set');
  process.exit(1);
}
const client = new pg.Client({ connectionString: url });
try {
  await client.connect();
  const purged = await withCaller(client, { kind: 'service' }, (c) => purgeExpiredPlaceCache(c));
  console.log(`purged ${purged} expired lead_place_cache rows`);
} catch (error) {
  console.error(`lead cache purge failed: ${(error as { code?: string }).code ?? 'error'}`);
  process.exitCode = 1;
} finally {
  await client.end().catch(() => undefined);
}
