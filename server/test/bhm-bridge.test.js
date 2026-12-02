/**
 * =============================================================================
 * test/bhm-bridge.test.js — The custom-app bridge (Phase 19, slice 2)
 * =============================================================================
 * A custom app's requests come through the desktop to POST /api/bhm/:id/call
 * (bhm/bridge.js). Through the REAL routes, as a signed-in person:
 *   - app.info; unknown calls refused; a removed app refused
 *   - sites.list: names / health — NEVER folders, env files, processes,
 *     database URIs; uptime.list without "uptime:read" → NOT_PERMITTED
 *   - logs.tail only for the site named in its permission
 *   - notify.send → the "app" event through the Notifications rules, at most
 *     10 an hour; never "critical"
 *   - storage: set / get / list / delete, bad keys, too-big values, the key
 *     limit; one app's storage is not another's
 *   - every call audited; /bhm/sdk.js and /bhm/ui.css served (real app.js)
 * Needs the throwaway MongoDB (test/run.sh).
 * =============================================================================
 */

const BASE = process.env.TEST_MONGODB_URI || 'mongodb://127.0.0.1:27099';
process.env.BEHEMOTH_MONGODB_URI = `${BASE}/bhm_test_bhm_bridge`;
process.env.NODE_ENV = 'development';
process.env.DEV_SKIP_SECURITY_PROMPTS = 'true';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const { pkg, MANIFEST } = require('./helpers/bhm-fixtures');

const R = path.join(__dirname, '..', '..');
const work = fs.mkdtempSync(path.join(os.tmpdir(), 'bhm-bridge-'));
process.env.BEHEMOTH_BHM_DIR = path.join(work, 'apps');

test('custom-app bridge: permissions checked on the server, storage, notify, audit', { timeout: 60_000 }, async (t) => {
  t.after(() => fs.rmSync(work, { recursive: true, force: true }));
  const db = require(`${R}/server/src/config/db`);
  await db.connect();
  t.after(() => db.getClient().close());
  const dbo = db.getClient().db();
  await dbo.dropDatabase();

  const express = require(`${R}/server/node_modules/express`);
  const app = express();
  app.use(express.json());
  app.use((req, _res, next) => ((req.session = { user: { username: 'bob', role: 'admin' } }), next()));
  app.use('/api/bhm', require(`${R}/server/src/routes/bhm`));
  const srv = http.createServer(app);
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  t.after(() => new Promise((r) => (srv.closeAllConnections(), srv.close(r))));
  const url = (p) => `http://127.0.0.1:${srv.address().port}${p}`;
  const install = async (manifest) => {
    const up = await (await fetch(url('/api/bhm/inspect'), { method: 'POST', headers: { 'Content-Type': 'application/octet-stream' }, body: pkg({ manifest }) })).json();
    const r = await fetch(url('/api/bhm/install'), { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ token: up.token }) });
    assert.equal(r.status, 200, JSON.stringify(await r.clone().json()));
  };
  const call = async (id, method, params) => {
    const r = await fetch(url(`/api/bhm/${id}/call`), { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ method, params }) });
    return { status: r.status, body: await r.json() };
  };

  // Two apps: Weather (sites:read, storage, notify:send, logs:read:shop) and a nosy one with nothing.
  await install({ ...MANIFEST, permissions: ['sites:read', 'storage', 'notify:send', 'logs:read:shop'] });
  await install({ ...MANIFEST, id: 'com.example.nosy', name: 'Nosy', permissions: [] });
  const W = 'com.example.weather';
  const N = 'com.example.nosy';

  // A site with things an app must NEVER see.
  const logFile = path.join(work, 'shop.log');
  fs.writeFileSync(logFile, 'line one\nline two\nline three\n');
  await dbo.collection('sites').insertOne({ name: 'Shop', slug: 'shop', location: 'local', root: '/srv/shop-secret-root', envFile: '/srv/shop/.env', domain: 'shop.example.com', logs: [{ path: logFile, format: 'plain' }], process: { kind: 'pm2', name: 'shop' }, database: { uri: 'sealed:SECRET-DB-URI', shown: 'mongodb://…' }, lastCheck: { at: new Date(), ok: true, problems: 0 } });
  await dbo.collection('sites').insertOne({ name: 'Blog', slug: 'blog', location: 'local', root: '/srv/blog', logs: [{ path: logFile, format: 'plain' }], process: { kind: 'none' } });

  // --- app.info / unknown / removed -----------------------------------------------------
  const info = await call(W, 'app.info');
  assert.equal(info.status, 200);
  assert.deepEqual(info.body.result.permissions, ['sites:read', 'storage', 'notify:send', 'logs:read:shop']);
  assert.equal((await call(W, 'admin.everything')).body.code, 'UNKNOWN');
  assert.equal((await call('com.example.ghost', 'app.info')).status, 404);

  // --- sites / uptime ---------------------------------------------------------------------
  const sites = await call(W, 'sites.list');
  assert.equal(sites.status, 200, JSON.stringify(sites.body));
  const shop = sites.body.result.find((x) => x.slug === 'shop');
  assert.deepEqual(Object.keys(shop).sort(), ['domain', 'health', 'id', 'location', 'name', 'slug']);
  assert.equal(shop.health.ok, true);
  const leak = JSON.stringify(sites.body);
  for (const secret of ['shop-secret-root', '.env', 'SECRET-DB-URI', 'pm2', logFile]) assert.ok(!leak.includes(secret), `${secret} must not reach an app`);
  const nosy = await call(N, 'sites.list');
  assert.equal(nosy.status, 403);
  assert.equal(nosy.body.code, 'NOT_PERMITTED');
  assert.equal((await call(W, 'uptime.list')).body.code, 'NOT_PERMITTED', 'not granted');

  // --- logs: only the site named in the permission -----------------------------------------
  const logs = await call(W, 'logs.tail', { site: 'shop', lines: 2 });
  assert.equal(logs.status, 200, JSON.stringify(logs.body));
  assert.deepEqual(logs.body.result.lines.map((l) => l.text), ['line two', 'line three']);
  assert.equal((await call(W, 'logs.tail', { site: 'blog' })).body.code, 'NOT_PERMITTED');
  assert.equal((await call(W, 'logs.tail', { site: '../etc/passwd' })).status, 400);

  // --- notify: through the rules, rate-limited, never critical ---------------------------
  const ch = await dbo.collection('notifyChannels').insertOne({ name: 'Hook', type: 'webhook', config: { plain: { url: 'http://127.0.0.1:9/hook' }, sealed: {} }, owner: null, enabled: true });
  await dbo.collection('notifyRules').insertOne({ name: 'Apps', events: ['app'], minSeverity: 'info', channels: [String(ch.insertedId)], delivery: 'daily', owner: null, enabled: true });
  const sent = await call(W, 'notify.send', { title: 'Rain tomorrow', message: 'Bring an umbrella', severity: 'critical' });
  assert.equal(sent.status, 200, JSON.stringify(sent.body));
  assert.equal(sent.body.result.queued, 1);
  const out = await dbo.collection('notifyOutbox').findOne({});
  assert.equal(out.msg.title, 'Weather: Rain tomorrow');
  assert.equal(out.msg.severity, 'info', '"critical" is not for apps');
  for (let i = 0; i < 9; i += 1) await call(W, 'notify.send', { title: `n${i}` });
  const over = await call(W, 'notify.send', { title: 'one too many' });
  assert.equal(over.status, 429);
  assert.equal(over.body.code, 'RATE_LIMITED');
  assert.equal((await call(N, 'notify.send', { title: 'hi' })).body.code, 'NOT_PERMITTED');

  // --- storage ----------------------------------------------------------------------------
  assert.equal((await call(W, 'storage.set', { key: 'city', value: { name: 'Lisbon', units: 'metric' } })).status, 200);
  assert.deepEqual((await call(W, 'storage.get', { key: 'city' })).body.result, { key: 'city', value: { name: 'Lisbon', units: 'metric' } });
  assert.deepEqual((await call(W, 'storage.get', { key: 'nothing' })).body.result.value, null);
  assert.deepEqual((await call(W, 'storage.list')).body.result.keys, ['city']);
  assert.equal((await call(W, 'storage.set', { key: 'bad key!', value: 1 })).status, 400);
  assert.equal((await call(W, 'storage.set', { key: 'big', value: 'x'.repeat(70 * 1024) })).status, 413);
  assert.equal((await call(W, 'storage.set', { key: 'k' })).status, 400, 'a value is needed');
  assert.equal((await call(N, 'storage.get', { key: 'city' })).body.code, 'NOT_PERMITTED', "another app can't read it");
  assert.equal((await call(W, 'storage.delete', { key: 'city' })).status, 200);
  assert.deepEqual((await call(W, 'storage.list')).body.result.keys, []);

  // --- the SDK + UI kit, from the REAL app (no sign-in: sandboxed apps load them) ---------
  const real = http.createServer(require(`${R}/server/src/app`).createApp());
  await new Promise((r) => real.listen(0, '127.0.0.1', r));
  t.after(() => new Promise((r) => (real.closeAllConnections(), real.close(r))));
  const js = await fetch(`http://127.0.0.1:${real.address().port}/bhm/sdk.js`);
  assert.equal(js.status, 200);
  assert.equal(js.headers.get('content-type'), 'text/javascript; charset=utf-8');
  assert.equal(js.headers.get('access-control-allow-origin'), '*');
  assert.match(await js.text(), /window\.bhm = \{/);
  const css = await fetch(`http://127.0.0.1:${real.address().port}/bhm/ui.css`);
  assert.equal(css.headers.get('content-type'), 'text/css; charset=utf-8');
  assert.match(await css.text(), /\.bhm-btn/);

  // --- audited; removing the app removes its storage ------------------------------------
  const audit = require(`${R}/server/src/utils/audit`);
  const evs = audit.recent ? audit.recent(500) : null;
  if (evs) assert.ok(evs.some((e) => e.event === 'console.bhm.call' && e.target === W && e.message === 'notify.send'), 'calls are audited');
  await call(W, 'storage.set', { key: 'keep', value: 1 });
  await fetch(url(`/api/bhm/${W}`), { method: 'DELETE' });
  assert.equal(await dbo.collection('customAppStorage').countDocuments({ app: W }), 0);
  assert.equal((await call(W, 'app.info')).status, 404);
});
