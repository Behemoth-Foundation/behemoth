/**
 * =============================================================================
 * test/bhm.test.js — Custom apps (.bhm packages, Phase 19 slice 1)
 * =============================================================================
 * Packages are built right here (a tiny zip writer) and signed the minisign
 * way (Ed25519 over BLAKE2b-512 of the file list — what `bhm pack` and
 * `minisign -S` make), then go through the REAL routes:
 *   - the checks: zip-slip, absolute paths, symlinks, file types, sizes,
 *     bhm.json (unknown keys, id, permissions, entry, icon), damage, a
 *     tampered signed package, SIGNATURE without PUBLICKEY
 *   - inspect → preview (permissions in words, UNSIGNED warning) → install
 *   - serving: exact MIME, the sandbox CSP, nosniff, only installed
 *     versions and package file types, no path tricks
 *   - updates: same key OK (new permissions listed), another key refused,
 *     unsigned → signed refused, downgrade refused; remove
 * Needs the throwaway MongoDB (test/run.sh).
 * =============================================================================
 */

const BASE = process.env.TEST_MONGODB_URI || 'mongodb://127.0.0.1:27099';
process.env.BEHEMOTH_MONGODB_URI = `${BASE}/bhm_test_bhm`;
process.env.NODE_ENV = 'development';
process.env.DEV_SKIP_SECURITY_PROMPTS = 'true'; // the 2FA step-up (no root helper here)

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');

const R = path.join(__dirname, '..', '..');
const work = fs.mkdtempSync(path.join(os.tmpdir(), 'bhm-test-'));
process.env.BEHEMOTH_BHM_DIR = path.join(work, 'apps');

const { zip, minisignKey, pkg, MANIFEST } = require('./helpers/bhm-fixtures');

test('custom apps: package checks, install, sandboxed serving, updates, remove', { timeout: 60_000 }, async (t) => {
  t.after(() => fs.rmSync(work, { recursive: true, force: true }));
  const db = require(`${R}/server/src/config/db`);
  await db.connect();
  t.after(() => db.getClient().close());
  await db.getClient().db().dropDatabase();

  const express = require(`${R}/server/node_modules/express`);
  const app = express();
  app.use(express.json());
  app.use((req, _res, next) => ((req.session = { user: { username: 'alice', role: 'admin' } }), next()));
  app.use('/api/bhm', require(`${R}/server/src/routes/bhm`));
  app.get('/bhm-apps/{*splat}', (req, res, next) => require(`${R}/server/src/bhm`).serve(req, res).catch(next));
  const srv = http.createServer(app);
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  t.after(() => new Promise((r) => (srv.closeAllConnections(), srv.close(r))));
  const url = (p) => `http://127.0.0.1:${srv.address().port}${p}`;
  const upload = async (buf) => {
    const r = await fetch(url('/api/bhm/inspect'), { method: 'POST', headers: { 'Content-Type': 'application/octet-stream' }, body: buf });
    return { status: r.status, body: await r.json() };
  };
  const post = async (p, body) => {
    const r = await fetch(url(p), { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
    return { status: r.status, body: await r.json() };
  };
  const refused = async (buf, re, what) => {
    const r = await upload(buf);
    assert.equal(r.status, 400, `${what}: ${JSON.stringify(r.body)}`);
    assert.match(r.body.error, re, what);
  };

  // --- What a package may NOT be ---------------------------------------------------------
  await refused(Buffer.from('not a zip at all, sorry'), /isn't a zip/, 'not a zip');
  await refused(pkg({ extra: [{ name: '../evil.js', data: 'x' }] }), /"\.\."/, 'zip-slip');
  await refused(pkg({ extra: [{ name: 'app/../../evil.js', data: 'x' }] }), /"\.\."/, 'zip-slip inside');
  await refused(pkg({ extra: [{ name: '/etc/passwd.js', data: 'x' }] }), /relative/, 'absolute path');
  await refused(pkg({ extra: [{ name: 'app\\evil.js', data: 'x' }] }), /relative/, 'backslash');
  await refused(pkg({ extra: [{ name: 'app/link.js', data: '/etc/passwd', mode: 0o120777 }] }), /symbolic link/, 'symlink');
  await refused(pkg({ extra: [{ name: 'run.sh', data: 'rm -rf /' }] }), /\.sh files aren't allowed/, 'file type');
  await refused(pkg({ extra: [{ name: 'app/x.php', data: '<?php' }] }), /\.php files/, 'php');
  await refused(pkg({ extra: [{ name: 'app/big.js', data: 'x', badCrc: true }] }), /checksum/, 'damaged file');
  await refused(pkg({ extra: Array.from({ length: 501 }, (_, i) => ({ name: `f/${i}.js`, data: '' })) }), /too many files/, 'too many files');
  await refused(pkg({ extra: [{ name: 'a/b/c/d/e/f/g/h/i/j.js', data: '' }] }), /too deep/, 'depth');
  await refused(pkg({ manifest: { ...MANIFEST, serverCode: 'x' } }), /unknown key "serverCode"/, 'unknown key');
  await refused(pkg({ manifest: { ...MANIFEST, id: 'Weather App' } }), /reverse-DNS/, 'bad id');
  await refused(pkg({ manifest: { ...MANIFEST, permissions: ['admin:everything'] } }), /unknown permission/, 'unknown permission');
  await refused(pkg({ manifest: { ...MANIFEST, entry: 'missing.html' } }), /entry/, 'entry missing');
  await refused(pkg({ manifest: { ...MANIFEST, icon: 'app/js/app.js' } }), /icon/, 'icon not an image');
  await refused(pkg({ manifest: { ...MANIFEST, minBehemoth: '99.0.0' } }), /needs Behemoth 99\.0\.0/, 'too new');
  await refused(zip([{ name: 'index.html', data: '<p>' }]), /no bhm\.json/, 'no manifest');
  await refused(pkg({ extra: [{ name: 'SIGNATURE', data: 'x' }] }), /come together/, 'SIGNATURE alone');
  const key = minisignKey();
  await refused(pkg({ key, tamper: true }), /signature doesn't check out/, 'tampered after signing');

  // --- Inspect → preview → install (unsigned first) --------------------------------------
  const p1 = await upload(pkg());
  assert.equal(p1.status, 200, JSON.stringify(p1.body));
  assert.equal(p1.body.app.signer, null);
  assert.match(p1.body.warnings[0], /UNSIGNED/);
  assert.deepEqual(p1.body.permissions.map((x) => x.name), ['sites:read', 'storage']);
  assert.match(p1.body.permissions[0].means, /list of sites/);
  assert.equal(p1.body.needsServerCode, false);
  assert.equal((await post('/api/bhm/install', { token: 'nope' })).status, 410, 'an unknown token');
  const ins = await post('/api/bhm/install', { token: p1.body.token });
  assert.equal(ins.status, 200, JSON.stringify(ins.body));
  assert.equal(ins.body.app.entryUrl, '/bhm-apps/com.example.weather/1.0.0/index.html');
  assert.equal((await post('/api/bhm/install', { token: p1.body.token })).status, 410, 'a token works once');

  // --- Served sandboxed -------------------------------------------------------------------
  const page = await fetch(url(ins.body.app.entryUrl));
  assert.equal(page.status, 200);
  assert.equal(page.headers.get('content-type'), 'text/html; charset=utf-8');
  const csp = page.headers.get('content-security-policy');
  assert.match(csp, /^sandbox allow-scripts;/, 'an opaque, script-only sandbox');
  assert.match(csp, /connect-src 'none'/, 'no network');
  assert.match(csp, /frame-ancestors 'self'/);
  assert.doesNotMatch(csp, /allow-same-origin/);
  assert.equal(page.headers.get('x-content-type-options'), 'nosniff');
  const js = await fetch(url('/bhm-apps/com.example.weather/1.0.0/app/js/app.js'));
  assert.equal(js.headers.get('content-type'), 'text/javascript; charset=utf-8');
  assert.equal(js.headers.get('access-control-allow-origin'), '*', 'its opaque-origin page may load its own scripts');
  assert.equal((await fetch(url('/bhm-apps/com.example.weather/1.0.0/bhm.json'))).status, 200);
  for (const bad of ['/bhm-apps/com.example.weather/0.9.0/index.html', '/bhm-apps/com.example.nope/1.0.0/index.html', '/bhm-apps/com.example.weather/1.0.0/nope.js', '/bhm-apps/com.example.weather/1.0.0/%2e%2e/%2e%2e/package.json', '/bhm-apps/com.example.weather/1.0.0/..%2f..%2fbhm.json', '/bhm-apps/com.example.weather/1.0.0/app']) {
    assert.equal((await fetch(url(bad))).status, 404, bad);
  }
  assert.deepEqual((await (await fetch(url('/api/bhm'))).json()).apps.map((a) => [a.id, a.version, a.signer]), [['com.example.weather', '1.0.0', null]]);

  // --- Updates ---------------------------------------------------------------------------
  // unsigned → signed: a different "key" → refused
  const toSigned = await upload(pkg({ manifest: { ...MANIFEST, version: '1.1.0' }, key }));
  assert.equal(toSigned.status, 409);
  assert.equal(toSigned.body.code, 'OTHER_KEY');
  // downgrade refused
  const down = await upload(pkg({ manifest: { ...MANIFEST, version: '0.9.0' } }));
  assert.equal(down.body.code, 'DOWNGRADE');
  // remove, then install SIGNED
  const del = await fetch(url('/api/bhm/com.example.weather'), { method: 'DELETE' });
  assert.equal(del.status, 200);
  require(`${R}/server/src/bhm`).forget();
  assert.equal((await fetch(url('/bhm-apps/com.example.weather/1.0.0/index.html'))).status, 404, 'its files are gone');
  assert.equal(fs.existsSync(path.join(work, 'apps', 'com.example.weather')), false);
  const s1 = await upload(pkg({ key }));
  assert.equal(s1.body.app.signer.keyId, key.keyId, "the developer's key id");
  assert.deepEqual(s1.body.warnings, []);
  await post('/api/bhm/install', { token: s1.body.token });
  // same key, newer version, one more permission → OK, the new one listed
  const s2 = await upload(pkg({ manifest: { ...MANIFEST, version: '1.2.0', permissions: [...MANIFEST.permissions, 'notify:send'] }, key }));
  assert.equal(s2.status, 200, JSON.stringify(s2.body));
  assert.deepEqual(s2.body.update, { from: '1.0.0', newPermissions: ['notify:send'] });
  assert.equal((await post('/api/bhm/install', { token: s2.body.token })).status, 200);
  require(`${R}/server/src/bhm`).forget();
  assert.equal((await fetch(url('/bhm-apps/com.example.weather/1.2.0/index.html'))).status, 200);
  assert.equal((await fetch(url('/bhm-apps/com.example.weather/1.0.0/index.html'))).status, 404, 'the old version is gone');
  // ANOTHER key → refused
  const other = await upload(pkg({ manifest: { ...MANIFEST, version: '2.0.0' }, key: minisignKey() }));
  assert.equal(other.body.code, 'OTHER_KEY');
  assert.match(other.body.error, /ANOTHER key/);
  // signed → unsigned → refused
  assert.equal((await upload(pkg({ manifest: { ...MANIFEST, version: '2.0.0' } }))).body.code, 'OTHER_KEY');
});
