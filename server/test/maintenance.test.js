/**
 * =============================================================================
 * test/maintenance.test.js — Maintenance notices: signed webhooks, outbox, per-site change log
 * =============================================================================
 * End to end against a THROWAWAY MongoDB (test/run.sh starts one on :27099,
 * or set TEST_MONGODB_URI). Run: npm test (in server/) or ./behemoth.sh check.
 * =============================================================================
 */
// Phase 8 end-to-end: a throwaway mongod (:27099) + a real receiver using
// @behemoth/agent-node's maintenanceWebhook (which checks every signature).
const BASE = process.env.TEST_MONGODB_URI || 'mongodb://127.0.0.1:27099';
process.env.BEHEMOTH_MONGODB_URI = `${BASE}/bhm_test_maint`;
process.env.NODE_ENV = 'development';
const R = require('node:path').join(__dirname, '..', '..');
const assert = require('node:assert/strict');
const http = require('node:http');
const { maintenanceWebhook, maintenance: recvState } = require(`${R}/packages/agent-node`);
const db = require(`${R}/server/src/config/db`);

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let ok = 0; // eslint-disable-line no-unused-vars
const pass = (m) => (ok++, process.env.TEST_VERBOSE && console.log('  ✓', m));

const { test, after } = require('node:test');

test('Maintenance notices: signed webhooks, outbox, per-site change log', { timeout: 120_000 }, async () => {
  await db.connect();
  const dbo = db.getClient().db();
  await dbo.dropDatabase();
  const webhooks = require(`${R}/server/src/maintenance/webhooks`);
  const maint = require(`${R}/server/src/maintenance`);

  // --- receiver ---------------------------------------------------------
  let secret = null; // set after setHook
  const got = [];
  let mode = 'ok'; // 'ok' | 'fail' | 'redirect'
  let handler = null;
  const srv = http.createServer((req, res) => {
    if (mode === 'fail') return (req.resume(), res.writeHead(500).end());
    if (mode === 'redirect') return (req.resume(), res.writeHead(302, { Location: '/x' }).end());
    if (!handler) handler = maintenanceWebhook({ secret, onEvent: (t, d) => got.push([t, d]), onError: (e) => got.push(['ERROR', e.message]) });
    return handler(req, res);
  });
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  const url = `http://127.0.0.1:${srv.address().port}/hooks/behemoth`;

  // --- a site ---------------------------------------------------------------
  const { insertedId: sid } = await dbo.collection('sites').insertOne({ name: 'Shop', slug: 'shop', location: 'local', root: '/tmp', logs: [], process: { kind: 'none' }, maintenance: null });
  const siteId = String(sid);
  const { insertedId: sid2 } = await dbo.collection('sites').insertOne({ name: 'Blog', slug: 'blog', location: 'local', root: '/tmp', logs: [], process: { kind: 'none' }, maintenance: null });

  assert.deepEqual(await webhooks.connectedSites(), []);
  await assert.rejects(maint.create({ title: 'x', start: new Date(Date.now() + 3600e3), end: new Date(Date.now() + 7200e3), sites: [siteId] }, 'alice'), /connected maintenance webhook/);
  pass('no connected site → a window naming it is refused');

  await assert.rejects(webhooks.setHook(siteId, { url: 'ftp://x' }, 'alice'), /https/);
  await assert.rejects(webhooks.setHook(siteId, { url: 'https://u:p@x.example/h' }, 'alice'), /no user name/);
  const set = await webhooks.setHook(siteId, { url }, 'alice');
  assert.match(set.secret, /^whsec_[A-Za-z0-9+/=]{40,}$/);
  assert.equal(set.maintenance.connected, false);
  assert.equal(set.maintenance.secret, undefined);
  const stored = await dbo.collection('sites').findOne({ _id: sid });
  assert.ok(stored.maintenance.secret.startsWith('v1:') && !stored.maintenance.secret.includes(set.secret.slice(6, 20)), 'secret is sealed at rest');
  pass('setHook: whsec_ secret returned once, sealed at rest, not connected yet');

  // Wrong secret on the receiver → test fails (400 from verifyWebhook)
  secret = webhooks.newSecret();
  handler = null;
  let t = await webhooks.testHook(siteId, 'alice');
  assert.equal(t.ok, false);
  assert.equal(t.status, 400);
  assert.equal((await webhooks.connectedSites()).length, 0);
  pass('Test with the wrong secret on the app → refused (400), still not connected');

  mode = 'redirect';
  t = await webhooks.testHook(siteId, 'alice');
  assert.equal(t.ok, false);
  assert.match(t.error, /redirect/);
  pass('a 3xx is not success (redirects not followed)');

  mode = 'ok';
  secret = set.secret;
  handler = null;
  got.length = 0;
  t = await webhooks.testHook(siteId, 'alice');
  assert.equal(t.ok, true, JSON.stringify(t));
  assert.equal(got[0][0], 'maintenance.test');
  assert.equal(got[0][1].site.name, 'Shop');
  assert.deepEqual((await webhooks.connectedSites()).map((s) => s.name), ['Shop']);
  pass('Test with the right secret → 2xx, verified by agent-node, site connected');

  // Changing the address → not connected again
  const again = await webhooks.setHook(siteId, { url: `${url}?v=2` }, 'alice');
  assert.equal(again.secret, undefined, 'same secret kept');
  assert.equal(again.maintenance.connected, false);
  await webhooks.setHook(siteId, { url }, 'alice');
  t = await webhooks.testHook(siteId, 'alice');
  assert.equal(t.ok, true);
  pass('a new address must pass Test again; the secret is kept');

  // --- window lifecycle --------------------------------------------------
  got.length = 0;
  const w = await maint.create({ title: 'Updates', start: new Date(Date.now() + 3600e3), end: new Date(Date.now() + 7200e3), notice: 'Back soon', affects: 'Website', sites: [siteId] }, 'alice');
  await sleep(300);
  assert.deepEqual(got.map((g) => g[0]), ['maintenance.scheduled']);
  assert.equal(got[0][1].id, String(w._id));
  assert.equal(got[0][1].notice, 'Back soon');
  assert.equal(got[0][1].status, 'scheduled');
  assert.equal(recvState.current().status, 'scheduled');
  pass('create → maintenance.scheduled delivered with the notice');

  // Blog is not connected → can't be added
  await assert.rejects(maint.update(String(w._id), { title: 'Updates', start: w.start, end: w.end, sites: [siteId, String(sid2)] }, 'alice'), /connected/);
  pass('an unconnected site cannot be added to a window');

  // Change the window → scheduled again with the new times
  got.length = 0;
  await maint.update(String(w._id), { title: 'Updates v2', start: new Date(Date.now() - 1000), end: new Date(Date.now() + 7200e3), notice: 'Now', sites: [siteId] }, 'alice');
  await sleep(300);
  assert.deepEqual(got.map((g) => g[0]), ['maintenance.scheduled', 'maintenance.started']);
  assert.equal(recvState.active(), true);
  pass('update moving the start to now → scheduled (new state) then started');

  // End early → tick → ended
  got.length = 0;
  await maint.stop(String(w._id), 'alice');
  await sleep(300);
  assert.deepEqual(got.map((g) => g[0]), ['maintenance.ended']);
  assert.equal(recvState.active(), false);
  pass('end now → maintenance.ended; the app is out of maintenance');

  // Cancel a scheduled one
  got.length = 0;
  const w2 = await maint.create({ title: 'Later', start: new Date(Date.now() + 86400e3), end: new Date(Date.now() + 90000e3), sites: [siteId] }, 'alice');
  await sleep(200);
  await maint.stop(String(w2._id), 'alice');
  await sleep(300);
  assert.deepEqual(got.map((g) => g[0]), ['maintenance.scheduled', 'maintenance.cancelled']);
  pass('cancel → maintenance.cancelled');

  // --- retries + supersede -------------------------------------------------
  mode = 'fail';
  got.length = 0;
  const w3 = await maint.create({ title: 'Flaky', start: new Date(Date.now() + 86400e3), end: new Date(Date.now() + 90000e3), sites: [siteId] }, 'alice');
  await sleep(300);
  let row = await dbo.collection('maintenanceDeliveries').findOne({ windowId: String(w3._id) });
  assert.equal(row.status, 'pending');
  assert.equal(row.attempts, 1);
  assert.equal(row.lastStatus, 500);
  assert.ok(row.nextAt - Date.now() > 20_000, 'next try ~30 s later');
  const firstMsgId = row.msgId;
  // Newer event supersedes it
  await maint.update(String(w3._id), { title: 'Flaky v2', start: w3.start, end: w3.end, sites: [siteId] }, 'alice');
  await sleep(300);
  const rows = await dbo.collection('maintenanceDeliveries').find({ windowId: String(w3._id) }).sort({ createdAt: 1 }).toArray();
  assert.equal(rows[0].status, 'superseded');
  assert.equal(rows[1].status, 'pending');
  pass('a failed send is retried later; a newer event supersedes the waiting one');

  // Recovery: receiver up again, make it due, tick → delivered with the SAME msg id across retries
  mode = 'ok';
  const pendingId = rows[1]._id;
  const pendingMsg = rows[1].msgId;
  await dbo.collection('maintenanceDeliveries').updateOne({ _id: pendingId }, { $set: { nextAt: new Date() } });
  await webhooks.tick();
  row = await dbo.collection('maintenanceDeliveries').findOne({ _id: pendingId });
  assert.equal(row.status, 'delivered');
  assert.equal(row.attempts, 2);
  assert.equal(row.msgId, pendingMsg);
  assert.notEqual(firstMsgId, pendingMsg);
  assert.equal(got.at(-1)[1].title, 'Flaky v2');
  pass('retry delivers with the same webhook-id; only the latest state arrives');

  // Give up after all retries
  mode = 'fail';
  const w4 = await maint.create({ title: 'Dead', start: new Date(Date.now() + 86400e3), end: new Date(Date.now() + 90000e3), sites: [siteId] }, 'alice');
  await sleep(300);
  for (let i = 0; i < webhooks.RETRY_DELAYS.length; i++) {
    await dbo.collection('maintenanceDeliveries').updateMany({ windowId: String(w4._id), status: 'pending' }, { $set: { nextAt: new Date() } });
    await webhooks.tick();
  }
  row = await dbo.collection('maintenanceDeliveries').findOne({ windowId: String(w4._id) });
  assert.equal(row.status, 'failed');
  assert.equal(row.attempts, webhooks.RETRY_DELAYS.length + 1);
  const listed = (await maint.list()).find((x) => String(x._id) === String(w4._id));
  assert.equal(listed.deliveries[0].status, 'failed');
  assert.equal(listed.deliveries[0].site, 'Shop');
  pass(`after ${webhooks.RETRY_DELAYS.length + 1} tries → failed, shown on the window`);

  // --- change log per site ----------------------------------------------------
  const all = await maint.changes({ days: 1, source: 'maintenance' });
  const one = await maint.changes({ days: 1, source: 'maintenance', site: String(sid2) });
  assert.equal(all.rows.length, 7, JSON.stringify(all.rows.map((r) => r.kind)));
  assert.equal(one.rows.length, 0, 'Blog has no windows');
  const shop = await maint.changes({ days: 1, site: siteId });
  assert.equal(shop.site.name, 'Shop');
  assert.ok(shop.rows.some((r) => r.kind === 'cancelled'));
  await assert.rejects(maint.changes({ site: 'nope' }), /No such site/);
  pass('change log: per-site filter (windows, cancelled entries), unknown site refused');

  // Remove the hook → pending deliveries failed, site disconnected
  await webhooks.removeHook(siteId);
  assert.deepEqual(await webhooks.connectedSites(), []);
  pass('remove the webhook → not connected');

  srv.close();
  await dbo.dropDatabase();
  await db.getClient().close();
});
