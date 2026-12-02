/**
 * =============================================================================
 * test/bhm-updates.test.js — Custom-app updates (Phase 19, the Updates app)
 * =============================================================================
 * bhm/updates.js with the network replaced by a stand-in fetch:
 *   - an app publishing updates: newer version found; fetchUpdate → the
 *     normal install preview (same key) → install → up to date
 *   - refused: a wrong SHA-256, a package signed by ANOTHER key, a package
 *     whose version isn't the published one
 *   - the address rules (real DNS, no stand-in): http, loopback, private
 *     and localhost addresses are refused; a redirect to one too
 * Needs the throwaway MongoDB (test/run.sh).
 * =============================================================================
 */

const BASE = process.env.TEST_MONGODB_URI || 'mongodb://127.0.0.1:27099';
process.env.BEHEMOTH_MONGODB_URI = `${BASE}/bhm_test_bhm_updates`;
process.env.NODE_ENV = 'development';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { pkg, minisignKey, MANIFEST } = require('./helpers/bhm-fixtures');

const R = path.join(__dirname, '..', '..');
const work = fs.mkdtempSync(path.join(os.tmpdir(), 'bhm-updates-'));
process.env.BEHEMOTH_BHM_DIR = path.join(work, 'apps');

test('custom-app updates: found, fetched with the normal checks, refused when wrong', { timeout: 60_000 }, async (t) => {
  t.after(() => fs.rmSync(work, { recursive: true, force: true }));
  const db = require(`${R}/server/src/config/db`);
  await db.connect();
  t.after(() => db.getClient().close());
  await db.getClient().db().dropDatabase();
  const bhm = require(`${R}/server/src/bhm`);
  const updates = require(`${R}/server/src/bhm/updates`);

  const key = minisignKey();
  const FEED = 'https://updates.example.test/weather/latest.json';
  const manifest = { ...MANIFEST, updates: FEED };
  // Install 1.0.0 (signed).
  const p0 = await bhm.inspect(pkg({ manifest, key }), 'alice');
  await bhm.install(p0.token, 'alice');

  // The "internet": the feed + the packages it points at.
  const v2 = pkg({ manifest: { ...manifest, version: '1.1.0', permissions: [...manifest.permissions, 'notify:send'] }, key });
  const net = new Map();
  const publish = (version, buf, sha = crypto.createHash('sha256').update(buf).digest('hex')) => {
    net.set(FEED, Buffer.from(JSON.stringify({ version, url: `https://updates.example.test/weather/${version}.bhm`, sha256: sha, notes: `What's new in ${version}` })));
    net.set(`https://updates.example.test/weather/${version}.bhm`, buf);
  };
  const realFetch = global.fetch;
  t.after(() => {
    global.fetch = realFetch;
    delete process.env.BHM_UPDATES_ALLOW_PRIVATE;
  });
  global.fetch = async (u) => {
    const body = net.get(String(u));
    return body ? new Response(body, { status: 200 }) : new Response('nope', { status: 404 });
  };
  process.env.BHM_UPDATES_ALLOW_PRIVATE = '1'; // the stand-in has no DNS

  publish('1.1.0', v2);
  let rows = await updates.check({ refresh: true });
  assert.deepEqual(rows.map((r) => [r.id, r.version, r.latest, r.newer]), [['com.example.weather', '1.0.0', '1.1.0', true]]);
  const preview = await updates.fetchUpdate('com.example.weather', 'alice');
  assert.equal(preview.update.from, '1.0.0');
  assert.deepEqual(preview.update.newPermissions, ['notify:send'], 'a new permission is shown before installing');
  assert.equal(preview.notes, "What's new in 1.1.0");
  await bhm.install(preview.token, 'alice');
  rows = await updates.check({ refresh: true });
  assert.equal(rows[0].newer, false, 'up to date after installing');

  // A wrong checksum
  const v3 = pkg({ manifest: { ...manifest, version: '1.2.0' }, key });
  publish('1.2.0', v3, '0'.repeat(64));
  await assert.rejects(updates.fetchUpdate('com.example.weather', 'alice'), /SHA-256 doesn't match/);
  // Another developer's key (a hijacked feed)
  publish('1.2.0', pkg({ manifest: { ...manifest, version: '1.2.0' }, key: minisignKey() }));
  await assert.rejects(updates.fetchUpdate('com.example.weather', 'alice'), (e) => e.code === 'OTHER_KEY');
  // The package isn't the version the feed announced
  publish('1.3.0', v3);
  await assert.rejects(updates.fetchUpdate('com.example.weather', 'alice'), /says 1\.2\.0, the publisher said 1\.3\.0/);
  // An app without an updates address
  await assert.rejects(updates.fetchUpdate('com.example.nothing', 'alice'), /doesn't publish updates/);
  assert.match(bhm.inspect ? (await bhm.list())[0].updates : '', /^https:\/\//);

  // --- The address rules, with real DNS -----------------------------------------------
  delete process.env.BHM_UPDATES_ALLOW_PRIVATE;
  for (const [u, re] of [
    ['http://example.com/latest.json', /https/],
    ['https://127.0.0.1/latest.json', /private/],
    ['https://10.0.0.5/latest.json', /private/],
    ['https://[::1]/latest.json', /private/],
    ['https://localhost/latest.json', /private|resolve/],
    ['https://user:pw@example.com/x', /https/],
  ]) await assert.rejects(updates.safeUrl(u), re, u);
  // A public feed address that REDIRECTS to a private one: refused at the redirect.
  process.env.BHM_UPDATES_ALLOW_PRIVATE = '1';
  const pr = await bhm.inspect(pkg({ manifest: { ...MANIFEST, id: 'com.example.redirect', name: 'Redirect', updates: 'https://93.184.215.14/feed.json' } }), 'alice');
  await bhm.install(pr.token, 'alice');
  delete process.env.BHM_UPDATES_ALLOW_PRIVATE;
  global.fetch = async () => new Response('', { status: 302, headers: { location: 'https://127.0.0.1/steal' } });
  const red = (await updates.check({ refresh: true })).find((r) => r.id === 'com.example.redirect');
  assert.match(red.error, /127\.0\.0\.1 is a private/, 'the redirect target is checked too');
});
