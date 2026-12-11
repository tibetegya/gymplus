// P1 leads (issue #6): static guards. No outreach capability, no coupling to
// gym/member authorization, policy assumptions and non-blocking status documented.
import assert from 'node:assert/strict';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';
import { test } from 'node:test';

const root = new URL('../..', import.meta.url).pathname;
const read = (p: string) => readFileSync(join(root, p), 'utf8');
const walk = (dir: string): string[] =>
  readdirSync(dir).flatMap((name) => {
    const full = join(dir, name);
    return statSync(full).isDirectory() ? walk(full) : [full];
  });

const leadSources = [...walk(join(root, 'src/domain/leads')), ...walk(join(root, 'src/server/leads'))].map((f) => relative(root, f));
const migration = read('supabase/migrations/20261211010000_p1_sales_leads.sql');

test('lead modules contain no outreach capability (messaging SDKs, WhatsApp, SMS, email, send calls)', () => {
  assert.ok(leadSources.length >= 7);
  const outreach = /whatsapp|wa\.me|twilio|africastalking|nodemailer|sendgrid|mailgun|smtp|sendMessage|sendSms|sendEmail|mailto:|\bsms\b/i;
  for (const file of leadSources) assert.doesNotMatch(read(file), outreach, file);
  assert.doesNotMatch(migration.replace(/--.*$/gm, ''), /whatsapp|outreach|sms|email/i);
});

test('the only network call in lead code is the official Places API endpoint', () => {
  for (const file of leadSources) {
    const text = read(file);
    const urls = [...text.matchAll(/https?:\/\/[^\s'"`)]+/g)].map((m) => m[0]);
    for (const url of urls) {
      assert.ok(
        url.startsWith('https://places.googleapis.com/') || url.startsWith('https://www.google.com/maps/place/'),
        `${file} references ${url}`,
      );
    }
    if (/fetch\(/.test(text)) assert.equal(file, 'src/server/leads/places-source.ts');
  }
});

test('lead code and schema do not reference gym/member tenant or authorization tables', () => {
  const w1 = /public\.(gyms|gym_memberships|profiles|subscriptions|transactions|device_registrations|audit_events)\b|\/(tenant-scope|db-context|audit)\.ts/;
  for (const file of leadSources) assert.doesNotMatch(read(file), w1, file);
  const sqlBody = migration.replace(/--.*$/gm, '');
  assert.doesNotMatch(sqlBody, /public\.(gyms|gym_memberships|profiles|subscriptions|transactions|device_registrations|audit_events)/);
});

test('W1 migration is untouched by P1 (shared contract is read-only reuse of private.redact_*)', () => {
  const uses = [...migration.replace(/--.*$/gm, '').matchAll(/private\.([a-z_]+)/g)].map((m) => m[1]);
  assert.deepEqual([...new Set(uses)].sort(), ['redact_jsonb', 'redact_text']);
  assert.doesNotMatch(migration, /alter (table|function) (public|private)\.|create or replace function (public|private)\./i);
});

test('P1 is documented as non-blocking with Places policy, retention, consent/opt-out, attribution and deletion assumptions', () => {
  const doc = read('docs/leads/P1_LEAD_PIPELINE.md');
  for (const needle of [
    'non-blocking', 'thin member pilot', 'place_id', '30 days', 'Attribution', 'Opt-out', 'Deletion', 'Consent',
    'Data Protection and Privacy Act', 'No outreach', 'reviews', 'photos', 'Policy-sensitive assumptions',
    'https://developers.google.com/maps/documentation/places/web-service/policies',
    'Live-use sign-off', '3.2.3(c)', 'terms_3_2_3_c_derived_content_lead_list_use', 'P1_PLACES_LIVE_SIGNOFF',
    'npm run leads:purge', 'pg_cron', 'sales.operators',
  ]) {
    assert.ok(doc.includes(needle), `P1_LEAD_PIPELINE.md must mention ${needle}`);
  }
  assert.match(read('README.md'), /P1[\s\S]*non-blocking/);
});

test('the committed live sign-off is pending and lists every gate precondition', async () => {
  const { LIVE_SIGNOFF_PRECONDITIONS } = await import('../../src/server/leads/live-gate.ts');
  const signoff = JSON.parse(read('docs/leads/places-live-signoff.json'));
  assert.equal(signoff.status, 'pending', 'approving live use must be a deliberate, reviewed change');
  assert.deepEqual(Object.keys(signoff.covers).sort(), [...LIVE_SIGNOFF_PRECONDITIONS].sort());
  const doc = read('docs/leads/P1_LEAD_PIPELINE.md');
  for (const key of LIVE_SIGNOFF_PRECONDITIONS) assert.ok(doc.includes(key), `doc must explain ${key}`);
});

test('W1 server env never reads Places settings (member pilot needs none)', () => {
  assert.doesNotMatch(read('src/server/env.ts'), /PLACES/);
});
