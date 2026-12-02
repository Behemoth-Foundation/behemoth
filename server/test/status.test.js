/**
 * =============================================================================
 * test/status.test.js — Public status pages (Phase 17)
 * =============================================================================
 * The public files carry NO internals (no URLs, hosts, status codes, error
 * text), the 90-day bars come from the per-day counters, maintenance windows
 * of the page's sites and posted notes show, the logo must really be an
 * image, the page's one script matches the hash in its CSP, and deleting a
 * page removes its folder. Against a THROWAWAY MongoDB (test/run.sh).
 * =============================================================================
 */

const BASE = process.env.TEST_MONGODB_URI || 'mongodb://127.0.0.1:27099';
process.env.BEHEMOTH_MONGODB_URI = `${BASE}/bhm_test_status`;
process.env.NODE_ENV = 'development';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const R = path.join(__dirname, '..', '..');
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bhm-status-'));
process.env.BEHEMOTH_STATUS_DIR = dir;

test('Status pages: public files without internals', { timeout: 60_000 }, async (t) => {
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const db = require(`${R}/server/src/config/db`);
  await db.connect();
  const dbo = db.getClient().db();
  t.after(() => db.getClient().close());
  await dbo.dropDatabase();
  const status = require(`${R}/server/src/status`);

  const { insertedId: siteId } = await dbo.collection('sites').insertOne({ name: 'Shop', slug: 'shop', location: 'local', root: '/srv/shop', logs: [], process: { kind: 'none' } });
  const SECRET_URL = 'https://internal-10-0-0-7.corp.example:8443/health';
  const { insertedId: m1 } = await dbo.collection('uptimeMonitors').insertOne({ name: 'shop health (internal-10-0-0-7)', url: SECRET_URL, state: 'up', enabled: true, siteId: String(siteId), lastCheck: { ok: true, status: 200, error: null } });
  const { insertedId: m2 } = await dbo.collection('uptimeMonitors').insertOne({ name: 'api', url: 'http://10.0.0.8:3000/', state: 'down', enabled: true, lastCheck: { ok: false, status: 502, error: 'ECONNREFUSED 10.0.0.8:3000' } });
  const day = (n) => new Date(Date.now() - n * 86400_000).toISOString().slice(0, 10);
  await dbo.collection('uptimeDaily').insertMany([
    { monitorId: m1, day: day(0), n: 100, ok: 100 },
    { monitorId: m1, day: day(1), n: 100, ok: 90 },
    { monitorId: m1, day: day(89), n: 10, ok: 10 },
    { monitorId: m1, day: day(120), n: 10, ok: 0 }, // older than 90 days: not shown
    { monitorId: m2, day: day(0), n: 4, ok: 1 },
  ]);

  // Refusals.
  await assert.rejects(status.create({ title: 'S', slug: 'Bad Slug', components: [{ monitorId: String(m1), label: 'Shop' }] }, 'alice'), /short name/);
  await assert.rejects(status.create({ title: 'S', slug: 's', components: [{ monitorId: String(m1), label: '' }] }, 'alice'), /public name/);
  await assert.rejects(status.create({ title: 'S', slug: 's', components: [] }, 'alice'), /at least one/);
  const html = Buffer.from('<html><script>alert(1)</script></html>').toString('base64');
  await assert.rejects(status.create({ title: 'S', slug: 's', components: [{ monitorId: String(m1), label: 'Shop' }], logo: { type: 'image/png', data: html } }, 'alice'), /isn't the image/);
  await assert.rejects(status.create({ title: 'S', slug: 's', components: [{ monitorId: String(m1), label: 'Shop' }], logo: { type: 'image/svg+xml', data: html } }, 'alice'), /PNG, JPEG or WebP/);

  const png = Buffer.concat([Buffer.from('89504e470d0a1a0a', 'hex'), crypto.randomBytes(40)]).toString('base64');
  const page = await status.create({ title: 'Shop status <b>', slug: 'shop', intro: 'How we are doing', components: [{ monitorId: String(m1), label: 'Website' }, { monitorId: String(m2), label: 'API' }], sites: [String(siteId)], accent: '#ff0066', logo: { type: 'image/png', data: png } }, 'alice');
  await assert.rejects(status.create({ title: 'Again', slug: 'shop', components: [{ monitorId: String(m1), label: 'x' }] }, 'alice'), /short name/);

  // A note + a maintenance window naming the page's site.
  await status.note(page.id, { title: 'Slow checkout', body: 'Looking into it', state: 'investigating' }, 'alice');
  const now = Date.now();
  await dbo.collection('maintenanceWindows').insertOne({ kind: 'maintenance', title: 'DB upgrade', notice: 'Checkout may pause for 5 minutes.', start: new Date(now - 60_000), end: new Date(now + 3600_000), sites: [siteId], phase: 'active', createdBy: 'alice', createdAt: new Date() });

  await status.publishAll();
  const folder = path.join(dir, 'shop');
  const json = fs.readFileSync(path.join(folder, 'status.json'), 'utf8');
  const snap = JSON.parse(json);
  // NO internals anywhere in the public data.
  for (const leak of ['internal-10-0-0-7', '10.0.0.8', '8443', 'ECONNREFUSED', '502', 'health', 'http', String(m1), String(siteId), 'alice']) assert.ok(!json.includes(leak), `status.json must not contain "${leak}"`);
  assert.deepEqual(
    snap.components.map((c) => [c.name, c.state]),
    [
      ['Website', 'maintenance'],
      ['API', 'down'],
    ],
  );
  assert.equal(snap.overall, 'partial');
  const bars = snap.components[0].days;
  assert.equal(bars.length, 90);
  assert.equal(bars[89], 100);
  assert.equal(bars[88], 90);
  assert.equal(bars[0], 100, 'day 89 = the first bar; day 120 is not shown');
  assert.equal(bars.filter((x) => x == null).length, 87);
  assert.equal(snap.components[1].days[89], 25);
  assert.equal(snap.maintenance[0].title, 'DB upgrade');
  assert.equal(snap.maintenance[0].notice, 'Checkout may pause for 5 minutes.');
  assert.equal(snap.notes[0].title, 'Slow checkout');
  assert.equal(snap.logo, 'logo.png');
  assert.ok(fs.existsSync(path.join(folder, 'logo.png')));

  // The page: escaped title, one script, pinned by its hash.
  const page1 = fs.readFileSync(path.join(folder, 'index.html'), 'utf8');
  assert.match(page1, /<title>Shop status &lt;b&gt;<\/title>/);
  const scripts = [...page1.matchAll(/<script>([\s\S]*?)<\/script>/g)].map((m) => m[1]);
  assert.equal(scripts.length, 1);
  assert.match(page1, new RegExp(`script-src 'sha256-${crypto.createHash('sha256').update(scripts[0]).digest('base64').replace(/[+/]/g, (c) => `\\${c}`)}'`));
  assert.match(page1, /default-src 'none'/);
  assert.doesNotMatch(scripts[0], /innerHTML/, 'texts go in with textContent');

  // Resolve the note; remove the logo.
  const n = (await dbo.collection('statusPages').findOne({ slug: 'shop' })).notes[0];
  await status.note(page.id, { noteId: n.id, state: 'resolved' }, 'alice');
  await status.update(page.id, { title: 'Shop status', components: [{ monitorId: String(m1), label: 'Website' }], logo: null }, 'alice');
  const snap2 = JSON.parse(fs.readFileSync(path.join(folder, 'status.json'), 'utf8'));
  assert.equal(snap2.notes[0].state, 'resolved');
  assert.equal(snap2.logo, null);
  assert.ok(!fs.existsSync(path.join(folder, 'logo.png')), 'the old logo file is gone');
  assert.equal(snap2.maintenance.length, 0, 'no sites on the page any more → no windows');

  // Publishing on a domain = a static site in the page's folder (Phase 16 hosting).
  await status.update(page.id, { title: 'Shop status', components: [{ monitorId: String(m1), label: 'Website' }], domain: 'status.example.com', https: 'none' }, 'alice');
  const pub = await require(`${R}/server/src/sites/hosting`).preview(page.id, 'status');
  assert.equal(pub.file, '/etc/nginx/sites-available/behemoth-site-status-shop.conf');
  assert.match(pub.conf, /server_name status\.example\.com;/);
  assert.ok(pub.conf.includes(`root ${path.join(dir, 'shop')};`), 'served from the page\'s own folder');
  assert.match(pub.conf, /location ~ \/\\\.\(\?!well-known\/\) \{\n\s+return 404;/, 'dot files never');

  // Deleting the page removes its folder.
  await status.remove(page.id);
  assert.ok(!fs.existsSync(folder));
  await dbo.dropDatabase();
});
