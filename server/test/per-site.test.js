/**
 * =============================================================================
 * test/per-site.test.js — Per-site Database, Uptime and Logs
 * =============================================================================
 * End to end against a THROWAWAY MongoDB (test/run.sh starts one on :27099,
 * or set TEST_MONGODB_URI). Run: npm test (in server/) or ./behemoth.sh check.
 * =============================================================================
 */
// Phase 9 end-to-end against a throwaway mongod (:27099).
const BASE = process.env.TEST_MONGODB_URI || 'mongodb://127.0.0.1:27099';
process.env.BEHEMOTH_MONGODB_URI = `${BASE}/bhm_test_persite`;
process.env.NODE_ENV = 'development';
process.env.UPTIME_ENABLED = 'true';
const R = require('node:path').join(__dirname, '..', 'src');
const assert = require('node:assert/strict');
const db = require(`${R}/config/db`);
const secretBox = require(`${R}/utils/secretBox`);
let ok = 0; // eslint-disable-line no-unused-vars
const pass = (m) => (ok++, process.env.TEST_VERBOSE && console.log('  ✓', m));

const { test, after } = require('node:test');

test('Per-site Database, Uptime and Logs', { timeout: 120_000 }, async () => {
  await db.connect();
  const client = db.getClient();
  const dbo = client.db();
  await dbo.dropDatabase();
  await client.db('bhm_test_site_shop').dropDatabase();
  await client.db('bhm_test_site_shop2').dropDatabase();
  // The site's own database, with a secret-looking field.
  await client.db('bhm_test_site_shop').collection('customers').insertMany([{ name: 'Ann', password: 'hunter2', apiKey: 'k' }, { name: 'Bob' }]);
  await client.db('bhm_test_site_shop2').collection('orders').insertOne({ n: 1 });

  const sites = dbo.collection('sites');
  const shopUri = `${BASE}/bhm_test_site_shop`;
  const { insertedId: shop } = await sites.insertOne({ name: 'Shop', slug: 'shop', location: 'local', root: '/tmp', domain: 'shop.example.test', healthUrl: 'http://127.0.0.1:1/health', logs: [], process: { kind: 'none' }, database: { uri: secretBox.seal(shopUri), shown: 'x' } });
  const { insertedId: blog } = await sites.insertOne({ name: 'Blog', slug: 'blog', location: 'agent', agentId: '000000000000000000000000', root: '/srv/blog', domain: 'blog.example.test', healthUrl: '', logs: [{ path: '/var/log/blog.log', format: 'plain', label: 'blog' }], process: { kind: 'none' }, database: null });

  // ---------------- Database app ----------------
  const dbx = require(`${R}/dbx`);
  const own = await dbx.collections('');
  assert.ok(own.some((c) => c.name === 'sites'), "Behemoth's own db lists its collections");
  const sc = await dbx.collections(String(shop));
  assert.deepEqual(sc.map((c) => c.name), ['customers']);
  pass("collections(site) → the site's own database, not Behemoth's");
  const f = await dbx.find('customers', { filter: '{"name":"Ann"}' }, String(shop));
  assert.equal(f.docs.length, 1);
  assert.equal(f.docs[0].password, '••• hidden');
  assert.equal(f.docs[0].apiKey, '••• hidden');
  pass('find on a site db: masking kept (password, apiKey hidden)');
  await assert.rejects(dbx.find('customers', { filter: '{"$where":"1"}' }, String(shop)), /not allowed/);
  pass('$where still refused on a site db');
  await assert.rejects(dbx.collections(String(blog)), /has no database/);
  await assert.rejects(dbx.collections('64b000000000000000000000'), /No such site/);
  pass('site without a database → 400; unknown site → 404');
  const ov = await dbx.overview(String(shop));
  assert.equal(ov.database, 'bhm_test_site_shop');
  assert.equal(ov.site, 'Shop');
  assert.equal(ov.readOnlyUser, null);
  pass('overview(site) names the site db');
  // URI changed → new connection to the new database
  await sites.updateOne({ _id: shop }, { $set: { 'database.uri': secretBox.seal(`${BASE}/bhm_test_site_shop2`) } });
  assert.deepEqual((await dbx.collections(String(shop))).map((c) => c.name), ['orders']);
  pass("a changed site URI is picked up (old connection replaced)");
  await sites.updateOne({ _id: shop }, { $set: { 'database.uri': secretBox.seal('mongodb://127.0.0.1:1/x?serverSelectionTimeoutMS=500') } });
  const t0 = Date.now();
  await assert.rejects(dbx.collections(String(shop)), (e) => e.status === 502 && /Couldn't connect to Shop/.test(e.message) && !/127\.0\.0\.1:1\/x/.test(e.message.split(':').slice(0, 1).join('')));
  pass(`unreachable site db → 502 with a clear message (${Date.now() - t0} ms)`);

  // ---------------- Uptime ----------------
  const uptime = require(`${R}/uptime`);
  const mons = dbo.collection('uptimeMonitors');
  let n = await uptime.syncSites();
  assert.equal(n.added, 2);
  let autos = await mons.find({ auto: true }).sort({ name: 1 }).toArray();
  assert.deepEqual(autos.map((m) => [m.name, m.url]), [['Blog — website', 'https://blog.example.test/'], ['Shop — health', 'http://127.0.0.1:1/health']]);
  assert.equal(autos[1].siteId, String(shop));
  pass('syncSites: health URL, else https://domain/ — one default per site');
  n = await uptime.syncSites();
  assert.deepEqual(n, { added: 0, changed: 0, removed: 0 });
  pass('sync again: nothing to do');
  await sites.updateOne({ _id: shop }, { $set: { healthUrl: 'http://127.0.0.1:2/up' } });
  n = await uptime.syncSites();
  assert.equal(n.changed, 1);
  assert.equal((await mons.findOne({ siteId: String(shop), auto: true })).url, 'http://127.0.0.1:2/up');
  pass("the site's URL changed → its default monitor follows");
  const blogMon = await mons.findOne({ siteId: String(blog), auto: true });
  await uptime.remove(String(blogMon._id));
  assert.equal((await sites.findOne({ _id: blog })).uptimeAuto, false);
  n = await uptime.syncSites();
  assert.equal(n.added, 0);
  pass('deleting a default → not recreated (site.uptimeAuto=false)');
  await uptime.restoreSiteDefault(String(blog));
  assert.ok(await mons.findOne({ siteId: String(blog), auto: true }));
  pass('restoreSiteDefault brings it back');
  const shopMon = await mons.findOne({ siteId: String(shop), auto: true });
  const edited = await uptime.update(String(shopMon._id), { name: 'Shop API', url: 'http://127.0.0.1:2/up', everySec: 120 }, 'alice');
  assert.equal(edited.auto, false);
  assert.equal(edited.siteId, String(shop), 'siteId kept when not sent');
  await sites.updateOne({ _id: shop }, { $set: { healthUrl: 'http://127.0.0.1:3/other' } });
  n = await uptime.syncSites();
  assert.equal((await mons.findOne({ _id: shopMon._id })).url, 'http://127.0.0.1:2/up', "an admin's edited monitor isn't touched");
  pass("editing a default makes it the admin's (sync leaves it alone, siteId kept)");
  const sum = await uptime.summary({ site: String(blog) });
  assert.ok(sum.length >= 1 && sum.every((m) => m.siteId === String(blog)));
  pass('summary({site}) filters');
  await sites.deleteOne({ _id: blog });
  n = await uptime.syncSites();
  assert.ok(n.removed >= 1);
  assert.equal(await mons.countDocuments({ siteId: String(blog), auto: true }), 0);
  pass("site removed → its default monitor goes");
  await sites.insertOne({ _id: blog, name: 'Blog', slug: 'blog', location: 'agent', agentId: '000000000000000000000000', root: '/srv/blog', domain: 'blog.example.test', logs: [{ path: '/var/log/blog.log', format: 'plain' }], process: { kind: 'none' } });

  // ---------------- Logs ----------------
  const logs = require(`${R}/services/logs`);
  const all = await logs.list();
  const blogSrc = (await logs.list({ site: String(blog) })).sources;
  assert.deepEqual(blogSrc.map((s) => [s.id, s.kind]), [[`site-${blog}-soc`, 'soc']], 'an agent site: no file source, a SOC source');
  assert.ok(all.sources.some((s) => s.id === 'console-audit'));
  pass('list({site}) → only that site; an agent site gets its SOC source');
  const ev = dbo.collection('socEvents');
  const base = Date.now() - 60_000;
  for (let i = 0; i < 30; i++) await ev.insertOne({ t: new Date(base + i * 1000), source: 'server', type: 'web.request', severity: i % 10 === 0 ? 'high' : 'info', message: `line ${i}`, raw: i === 5 ? 'RAW five' : undefined, fields: { siteId: String(blog) } });
  await ev.insertOne({ t: new Date(), source: 'server', type: 'x', severity: 'info', message: 'other site', fields: { siteId: String(shop) } });
  const id = `site-${blog}-soc`;
  const tl = await logs.tail(id, 10);
  assert.equal(tl.lines.length, 10);
  assert.equal(tl.lines[9].text, 'web.request: line 29');
  assert.ok(tl.hasOlder);
  const ol = await logs.older(id, tl.olderBefore, 10);
  assert.equal(ol.lines[9].text, 'web.request: line 19');
  const ol2 = await logs.older(id, ol.olderBefore, 50);
  assert.equal(ol2.lines.length, 10);
  assert.equal(ol2.lines[5].text, 'RAW five');
  assert.equal(ol2.lines[0].level, 'error');
  assert.equal(ol2.hasOlder, false);
  pass('tail / older page through the site\'s SOC events oldest→newest (raw line when kept)');
  let fl = await logs.follow(id, tl.cursor);
  assert.equal(fl.lines.length, 0);
  await ev.insertOne({ t: new Date(), source: 'server', type: 'web.request', severity: 'info', message: 'new one', fields: { siteId: String(blog) } });
  fl = await logs.follow(id, tl.cursor);
  assert.deepEqual(fl.lines.map((l) => l.text), ['web.request: new one']);
  assert.notEqual(fl.cursor, tl.cursor);
  pass('follow returns only new lines for that site');
  await assert.rejects(logs.filePath(id), /Only file logs/);
  pass('download refused for a SOC source');

  await dbo.dropDatabase();
  await client.db('bhm_test_site_shop').dropDatabase();
  await client.db('bhm_test_site_shop2').dropDatabase();
  await client.close();
});
