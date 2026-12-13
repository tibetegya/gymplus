// `npm run dev`: the real app (src/server/http.ts) on a local rehearsal database,
// for trying the PWA in a browser without a Supabase project. LOCAL ONLY.
//
//  * database: shim + migrations + fixture seeds + the W5 rehearsal seed in a
//    fresh `gymplus_dev` database ($DATABASE_URL server, else a disposable
//    postgres:16-alpine container that is stopped on exit);
//  * auth: a random per-run HS256 secret stands in for Supabase Auth; the
//    script prints sign-in links (`/#access_token=...`, the same fragment a
//    Supabase magic link uses) for the rehearsal identities. The OTP sign-in
//    form needs a real Supabase project and does not work here;
//  * catalogue: a two-exercise static catalogue instead of the openGym fork.
import { randomBytes, createHmac } from 'node:crypto';
import { createServer } from 'node:http';
import pg from 'pg';
import { OPENGYM_FORK } from '../src/domain/exercise-catalog.ts';
import { createReceptionFeed } from '../src/server/access/feed.ts';
import { SecretValue } from '../src/server/env.ts';
import { createApp } from '../src/server/http.ts';
import { createHs256Verifier } from '../src/server/onboarding/auth.ts';
import { createStaticCatalogProvider } from '../src/server/workouts/opengym-adapter.ts';
import { applyFiles, openServer, recreateDatabase, REHEARSAL_SEED, testSchemaFiles, waitForServer } from './lib/db.ts';

const PORT = Number(process.env.PORT ?? 8080);
const ORIGIN = `http://127.0.0.1:${PORT}`;
const ISSUER = 'http://supabase.dev.invalid/auth/v1';
const SECRET = randomBytes(32).toString('base64url');

const IDENTITIES: [string, string][] = [
  ['R1 owner (staff console, reception tablet, join QR)', 'f1000000-0000-4000-8000-000000000001'],
  ['R1 member Nora: plan, no device yet (register, pass, check in; a 2nd profile practises device recovery)', 'f1000000-0000-4000-8000-000000000006'],
  ['Fresh sign-up, no gym (join by the owner\'s Join QR, or directory join)', 'f9000000-0000-4000-8000-000000000002'],
];
// Other rehearsal identities own seeded device secrets a browser cannot import: they would only show "device pending".

function mint(sub: string): string {
  const enc = (o: object) => Buffer.from(JSON.stringify(o)).toString('base64url');
  const input = `${enc({ alg: 'HS256', typ: 'JWT' })}.${enc({
    iss: ISSUER, sub, aud: 'authenticated', role: 'authenticated', is_anonymous: false, exp: Math.floor(Date.now() / 1000) + 12 * 3600,
  })}`;
  return `${input}.${createHmac('sha256', SECRET).update(input).digest('base64url')}`;
}

const server = openServer();
await waitForServer(server.url);
const url = await recreateDatabase(server.url, 'gymplus_dev');
await applyFiles(url, [...testSchemaFiles(), REHEARSAL_SEED], () => undefined);

const pool = new pg.Pool({ connectionString: url, max: 10 });
const feed = await createReceptionFeed(pool);
const app = createApp({
  pool, feed,
  verifier: createHs256Verifier(new SecretValue(SECRET), { issuer: ISSUER }),
  appOrigin: ORIGIN,
  passKey: new SecretValue(randomBytes(32).toString('base64url')),
  catalog: createStaticCatalogProvider([
    { id: 'barbell-back-squat', name: 'Barbell Back Squat', category: 'strength', primaryMuscles: ['quadriceps'], equipment: ['barbell'], instructions: ['Brace, sit down between your hips, drive up.'], textSource: 'opengym' },
    { id: 'push-up', name: 'Push-up', category: 'bodyweight', primaryMuscles: ['chest'], equipment: [], instructions: ['Keep a straight line from head to heels.'], textSource: 'opengym' },
  ], { source_url: OPENGYM_FORK.repository, source_commit: OPENGYM_FORK.published_commit }),
  publicConfig: { supabaseUrl: 'http://supabase.dev.invalid', supabaseAnonKey: 'dev-has-no-anon-key' },
});
const http = createServer((req, res) => void app.handler(req, res)).listen(PORT, '127.0.0.1');
const metrics = createServer(app.metricsHandler).listen(PORT + 1, '127.0.0.1');

console.log(`\nGymplus dev server: ${ORIGIN}  (metrics: http://127.0.0.1:${PORT + 1}/metrics)`);
console.log('Open one sign-in link per browser profile (each profile is one phone):\n');
for (const [label, id] of IDENTITIES) console.log(`  ${label}\n  ${ORIGIN}/#access_token=${mint(id)}&expires_in=43200\n`);

const stop = () => {
  http.close();
  metrics.close();
  http.closeAllConnections();
  void feed.close().finally(() => pool.end()).finally(() => server.stop());
};
process.once('SIGINT', stop);
process.once('SIGTERM', stop);
