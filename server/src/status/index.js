/**
 * =============================================================================
 * status/index.js — Public status pages (Uptime → Status pages, Phase 17)
 * =============================================================================
 * A status page (statusPages) shows chosen uptime monitors under PUBLIC names:
 *   { slug, title, intro, components: [{ monitorId, label }], sites: [siteId]
 *     (their maintenance windows are shown), accent '#rrggbb', logo
 *     { type, data (base64) } | null, domain, https, email, agree,
 *     notes: [{ id, at, by, title, body, state: investigating | identified |
 *              monitoring | resolved, resolvedAt }],
 *     hosting: { status } (Phase 16's apply/remove for its domain),
 *     createdBy/At, updatedBy/At }
 *
 * THE KEY SECURITY CHOICE: the page is STATIC FILES. Every minute Behemoth
 * writes <STATUS_DIR>/<slug>/{index.html, status.json, logo.*}; a web server
 * serves only those files (nginx / Caddy through Phase 16's hosting, or the
 * Cloudflare tunnel's local listener) — Behemoth's own API is never behind
 * them. status.json holds NO internals: no URLs, IPs, hosts, status codes
 * or error text — only the public names, up / down / maintenance, 90 daily
 * uptime percentages, the maintenance windows' own public notices and the
 * notes an admin posted.
 *
 * index.html is fixed (pageHtml): its one inline script is pinned by a
 * SHA-256 in its Content-Security-Policy, it loads only status.json and the
 * logo from the same folder, and it puts every text in with textContent
 * (never as HTML).
 *
 * STATUS_DIR: BEHEMOTH_STATUS_DIR, else /var/www/behemoth-status on a real
 * server (deploy.sh makes it, owned by Behemoth's user), server/data/status
 * in development; Docker sets /srv/www/status (the www volume Caddy reads).
 * =============================================================================
 */

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { ObjectId } = require('mongodb');
const config = require('../config/env');
const db = require('../config/db');
const log = require('../utils/logger')('status');

const DAY = 86400_000;
const col = () => db.getClient().db().collection('statusPages');
const httpError = (status, message, code) => Object.assign(new Error(message), { status, code });
const SLUG_RE = /^[a-z0-9](?:[a-z0-9-]{0,40}[a-z0-9])?$/;
const DOMAIN_RE = /^(?=.{4,253}$)([a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/;
const NOTE_STATES = ['investigating', 'identified', 'monitoring', 'resolved'];
const LOGO_TYPES = { 'image/png': 'png', 'image/jpeg': 'jpg', 'image/webp': 'webp' }; // no SVG: it can carry script

function statusDir() {
  if (process.env.BEHEMOTH_STATUS_DIR) return path.resolve(process.env.BEHEMOTH_STATUS_DIR);
  if (config.isProduction && !config.container) return '/var/www/behemoth-status';
  return path.join(__dirname, '..', '..', 'data', 'status');
}

const oid = (id) => {
  if (!ObjectId.isValid(String(id))) throw httpError(404, 'No such status page.');
  return new ObjectId(String(id));
};
const text = (v, max) => String(v ?? '').replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/g, '').trim().slice(0, max);

// -----------------------------------------------------------------------------
// The pages (admins)
// -----------------------------------------------------------------------------
async function clean(b, existing) {
  const title = text(b.title, 80);
  if (!title) throw httpError(400, 'Give the status page a title.');
  const slug = String(b.slug ?? existing?.slug ?? '')
    .toLowerCase()
    .trim();
  if (!SLUG_RE.test(slug)) throw httpError(400, 'Its short name: lowercase letters, digits and dashes (e.g. status or shop-status).');
  const ms = await db.getClient().db().collection('uptimeMonitors').find({}, { projection: { _id: 1, name: 1 } }).toArray();
  const known = new Map(ms.map((m) => [String(m._id), m.name]));
  const components = (Array.isArray(b.components) ? b.components : []).slice(0, 40).map((c) => {
    const id = String(c?.monitorId || '');
    if (!known.has(id)) throw httpError(400, 'A component points at a monitor that no longer exists.');
    // The PUBLIC name — never defaults to anything with a URL in it.
    const label = text(c.label, 60);
    if (!label) throw httpError(400, `Give "${known.get(id)}" a public name (what visitors see).`);
    return { monitorId: id, label };
  });
  if (!components.length) throw httpError(400, 'Pick at least one monitor to show.');
  const siteIds = (Array.isArray(b.sites) ? b.sites : []).map(String).filter((x) => ObjectId.isValid(x)).slice(0, 50);
  const accent = /^#[0-9a-f]{6}$/i.test(String(b.accent || '')) ? String(b.accent).toLowerCase() : '#4f7cff';
  let logo = existing?.logo || null;
  if (b.logo === null) logo = null;
  else if (b.logo?.data) {
    const type = String(b.logo.type || '');
    if (!LOGO_TYPES[type]) throw httpError(400, 'Logo: a PNG, JPEG or WebP image.');
    const buf = Buffer.from(String(b.logo.data), 'base64');
    if (buf.length > 200 * 1024) throw httpError(400, 'Logo: at most 200 KB.');
    // The bytes must really be that kind of image (not an HTML file renamed).
    const magic = { png: buf.subarray(0, 4).toString('hex') === '89504e47', jpg: buf.subarray(0, 3).toString('hex') === 'ffd8ff', webp: buf.subarray(8, 12).toString() === 'WEBP' };
    if (!magic[LOGO_TYPES[type]]) throw httpError(400, "Logo: that file isn't the image it says it is.");
    logo = { type, data: buf.toString('base64') };
  }
  const domain = String(b.domain || '')
    .trim()
    .toLowerCase();
  if (domain && !DOMAIN_RE.test(domain)) throw httpError(400, 'Custom domain: like status.example.com.');
  // The domain it's published on stays fixed while it's published (unpublish first).
  if (existing?.hosting?.status?.state === 'ok' && existing.domain && domain !== existing.domain) throw httpError(409, 'Unpublish the page before changing its domain.');
  return {
    slug,
    title,
    intro: text(b.intro, 400),
    components,
    sites: siteIds,
    accent,
    logo,
    domain,
    https: ['none', 'letsencrypt', 'cloudflare'].includes(b.https) ? b.https : 'letsencrypt',
    email: text(b.email, 254),
    agree: b.agree === true,
  };
}

const publicPage = (p) => ({
  id: String(p._id),
  ...Object.fromEntries(Object.entries(p).filter(([k]) => !['_id', 'logo', 'tunnel'].includes(k))),
  // Where publishing would happen: this server (helper) / Docker (Caddy) / dev (none).
  hostingMode: require('../sites/hosting').mode({ location: 'local' }),
  logo: p.logo ? { type: p.logo.type, size: Math.round((p.logo.data.length * 3) / 4) } : null,
  path: `${statusDir()}/${p.slug}`,
});

async function get(id) {
  const p = await col().findOne({ _id: oid(id) });
  if (!p) throw httpError(404, 'No such status page.');
  return publicPage(p);
}

async function list() {
  return (await col().find({}).sort({ title: 1 }).toArray()).map(publicPage);
}

async function create(b, by) {
  const doc = await clean(b);
  if (await col().findOne({ slug: doc.slug })) throw httpError(409, 'Another status page has that short name.');
  const now = new Date();
  const r = await col().insertOne({ ...doc, notes: [], createdBy: by, createdAt: now, updatedBy: by, updatedAt: now });
  await publishOne({ ...doc, _id: r.insertedId, notes: [] }).catch((err) => log.warn(`status page ${doc.slug}: ${err.message}`));
  return publicPage({ ...doc, _id: r.insertedId, notes: [] });
}

async function update(id, b, by) {
  const p = await col().findOne({ _id: oid(id) });
  if (!p) throw httpError(404, 'No such status page.');
  const doc = await clean({ ...b, slug: p.slug }, p); // the short name is its folder: fixed once made
  await col().updateOne({ _id: p._id }, { $set: { ...doc, updatedBy: by, updatedAt: new Date() } });
  const saved = { ...p, ...doc };
  await publishOne(saved).catch((err) => log.warn(`status page ${p.slug}: ${err.message}`));
  return publicPage(saved);
}

async function remove(id) {
  const p = await col().findOne({ _id: oid(id) });
  if (!p) throw httpError(404, 'No such status page.');
  if (p.hosting?.status?.state === 'ok') throw httpError(409, 'Its domain is still served — remove that first (Publish → Remove), then delete the page.');
  await col().deleteOne({ _id: p._id });
  fs.rmSync(path.join(statusDir(), p.slug), { recursive: true, force: true });
  return { ok: true, title: p.title };
}

/** Post a short incident note ("Investigating slow checkout"), or update one. */
async function note(id, b, by) {
  const p = await col().findOne({ _id: oid(id) });
  if (!p) throw httpError(404, 'No such status page.');
  const state = NOTE_STATES.includes(b.state) ? b.state : 'investigating';
  const notes = [...(p.notes || [])];
  if (b.noteId) {
    const n = notes.find((x) => x.id === b.noteId);
    if (!n) throw httpError(404, 'No such note.');
    Object.assign(n, { state, ...(b.body != null ? { body: text(b.body, 1000) } : {}), updatedAt: new Date(), updatedBy: by, ...(state === 'resolved' && !n.resolvedAt ? { resolvedAt: new Date() } : {}) });
  } else {
    const title = text(b.title, 120);
    if (!title) throw httpError(400, 'A note needs a title (e.g. "Slow checkout").');
    notes.unshift({ id: crypto.randomBytes(6).toString('hex'), at: new Date(), by, title, body: text(b.body, 1000), state, ...(state === 'resolved' ? { resolvedAt: new Date() } : {}) });
  }
  // Keep it small: open notes + resolved ones from the last 30 days.
  const kept = notes.filter((n) => n.state !== 'resolved' || Date.now() - new Date(n.resolvedAt || n.at).getTime() < 30 * DAY).slice(0, 50);
  await col().updateOne({ _id: p._id }, { $set: { notes: kept } });
  await publishOne({ ...p, notes: kept }).catch(() => {});
  return { notes: kept, title: p.title };
}

// -----------------------------------------------------------------------------
// The public data (NO internals) + the files
// -----------------------------------------------------------------------------
/** status.json for one page. */
async function snapshot(p) {
  const uptime = require('../uptime');
  const ids = p.components.map((c) => c.monitorId);
  const monitors = await db
    .getClient()
    .db()
    .collection('uptimeMonitors')
    .find({ _id: { $in: ids.filter((x) => ObjectId.isValid(x)).map((x) => new ObjectId(x)) } }, { projection: { state: 1, enabled: 1, siteId: 1 } })
    .toArray();
  const byId = new Map(monitors.map((m) => [String(m._id), m]));
  const days = await uptime.days(ids, 90);
  // Maintenance windows naming one of the page's sites (their PUBLIC notice).
  const windows = p.sites?.length ? (await require('../maintenance').list({ include: 'upcoming' })).filter((w) => (w.sites || []).some((s) => p.sites.includes(String(s)))) : [];
  const activeSites = new Set(windows.filter((w) => w.phase === 'active').flatMap((w) => (w.sites || []).map(String)));
  const components = p.components.map((c) => {
    const m = byId.get(c.monitorId);
    let state = !m || m.enabled === false ? 'unknown' : m.state === 'up' ? 'up' : m.state === 'down' ? 'down' : 'unknown';
    if (m?.siteId && activeSites.has(String(m.siteId))) state = 'maintenance';
    const ds = days[c.monitorId] || [];
    const known = ds.filter((d) => d.pct != null);
    return { name: c.label, state, uptime90: known.length ? Math.round((known.reduce((a, d) => a + d.pct, 0) / known.length) * 100) / 100 : null, days: ds.map((d) => d.pct) };
  });
  const down = components.filter((c) => c.state === 'down').length;
  const overall = down && down === components.length ? 'outage' : down ? 'partial' : components.some((c) => c.state === 'maintenance') ? 'maintenance' : components.every((c) => c.state === 'unknown') ? 'unknown' : 'operational';
  return {
    title: p.title,
    intro: p.intro || '',
    accent: p.accent,
    logo: p.logo ? `logo.${LOGO_TYPES[p.logo.type]}` : null,
    generatedAt: new Date().toISOString(),
    overall,
    components,
    firstDay: new Date(Date.now() - 89 * DAY).toISOString().slice(0, 10),
    maintenance: windows.map((w) => ({ title: text(w.title, 120), notice: text(w.notice, 500), start: w.start, end: w.end, phase: w.phase })),
    notes: (p.notes || []).filter((n) => n.state !== 'resolved' || Date.now() - new Date(n.resolvedAt || n.at).getTime() < 7 * DAY).map((n) => ({ title: n.title, body: n.body, state: n.state, at: n.at, updatedAt: n.updatedAt || null, resolvedAt: n.resolvedAt || null })),
  };
}

const { SCRIPT_HASH, pageHtml } = require('./page');

/** Write a file without ever leaving a half-written one. */
function writeAtomic(file, data) {
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, data, { mode: 0o644 });
  fs.renameSync(tmp, file);
}

async function publishOne(p) {
  const dir = path.join(statusDir(), p.slug);
  fs.mkdirSync(dir, { recursive: true, mode: 0o755 });
  const snap = await snapshot(p);
  writeAtomic(path.join(dir, 'index.html'), pageHtml(p.title));
  writeAtomic(path.join(dir, 'status.json'), `${JSON.stringify(snap)}\n`);
  for (const ext of Object.values(LOGO_TYPES)) {
    const f = path.join(dir, `logo.${ext}`);
    if (p.logo && LOGO_TYPES[p.logo.type] === ext) writeAtomic(f, Buffer.from(p.logo.data, 'base64'));
    else fs.rmSync(f, { force: true });
  }
  return snap;
}

/** Every page, every minute; folders of deleted pages go. */
async function publishAll() {
  const pages = await col().find({}).toArray();
  for (const p of pages) await publishOne(p).catch((err) => log.warn(`status page ${p.slug}: ${err.message}`));
  const keep = new Set(pages.map((p) => p.slug));
  let dirs = [];
  try {
    dirs = fs.readdirSync(statusDir(), { withFileTypes: true });
  } catch {
    dirs = [];
  }
  for (const d of dirs) if (d.isDirectory() && SLUG_RE.test(d.name) && !keep.has(d.name) && fs.existsSync(path.join(statusDir(), d.name, 'status.json'))) fs.rmSync(path.join(statusDir(), d.name), { recursive: true, force: true });
}

/** What the admin sees as a preview: the page itself (same file) + its data. */
async function preview(id) {
  const p = await col().findOne({ _id: oid(id) });
  if (!p) throw httpError(404, 'No such status page.');
  return { snapshot: await snapshot(p), html: pageHtml(p.title) };
}

/** The preview's files (the page loads them relative to a <base> in the API). */
async function previewFile(id, name) {
  const p = await col().findOne({ _id: oid(id) });
  if (!p) throw httpError(404, 'No such status page.');
  if (name === 'status.json') return { type: 'application/json', body: JSON.stringify(await snapshot(p)) };
  if (p.logo && name === `logo.${LOGO_TYPES[p.logo.type]}`) return { type: p.logo.type, body: Buffer.from(p.logo.data, 'base64') };
  throw httpError(404, 'No such file.');
}

let timer = null;
function start() {
  if (timer) return;
  col()
    .createIndex({ slug: 1 }, { unique: true })
    .catch(() => {});
  const tick = () => publishAll().catch((err) => log.warn(`status pages: ${err.message}`));
  setTimeout(tick, 5000).unref();
  timer = setInterval(tick, 60_000);
  timer.unref();
}
function stop() {
  clearInterval(timer);
  timer = null;
}

module.exports = { get, list, create, update, remove, note, preview, previewFile, snapshot, publishOne, publishAll, pageHtml, statusDir, start, stop, SCRIPT_HASH };
