/**
 * =============================================================================
 * bhm/index.js — Custom apps: install, update, remove, serve (Phase 19)
 * =============================================================================
 * INSTALL is two steps, so the admin sees what they're approving:
 *   1. inspect(buffer)  the package is checked (bhm/package.js) and held in
 *                       memory for 15 minutes under a token → what it is:
 *                       name, version, author, signer (or UNSIGNED), the
 *                       permissions it asks for in plain words, and whether
 *                       it's an update (from which version)
 *   2. install(token)   after the admin approves (the server code on a real
 *                       server, else a fresh 2FA step-up — routes/bhm.js):
 *                       files written to <data>/bhm-apps/<id>/<version>/,
 *                       the record saved, the old version's files removed.
 * UPDATES: the same id AND the same signing key (an unsigned app stays
 * unsigned). A different key = uninstall first. Never a downgrade.
 *
 * SERVING (serve()): /bhm-apps/<id>/<version>/<path>, only for installed apps,
 * each file with exactly its MIME type and a Content-Security-Policy that
 * SANDBOXES it: an opaque origin (no Behemoth cookies, no API), scripts only
 * from the package, no network at all (connect-src 'none') — it talks to
 * Behemoth only through the bridge (postMessage, Phase 19 slice 2). Framed
 * only by Behemoth itself.
 *
 * Records: collection customApps { _id: id, name, version, description,
 * category, icon, entry, author, homepage, permissions (= granted at
 * install), routes, signer: { keyId, publicKey } | null, digest, size,
 * installedBy/At, updatedBy/At }.
 * =============================================================================
 */

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const config = require('../config/env');
const db = require('../config/db');
const pkg = require('./package');
const log = require('../utils/logger')('bhm');

const col = () => db.getClient().db().collection('customApps');
const httpError = (status, message, code) => Object.assign(new Error(message), { status, code });
const updates = () => require('../services/updates');

/** Where installed apps' files live (next to Behemoth's other data). */
const root = () => process.env.BEHEMOTH_BHM_DIR || path.resolve(config.installRoot, 'server', 'data', 'bhm-apps');

// Uploads waiting for approval: token → { at, inspected, by }. In memory, 15 minutes.
const pending = new Map();
const PENDING_MS = 15 * 60_000;
function sweep() {
  for (const [k, v] of pending) if (Date.now() - v.at > PENDING_MS) pending.delete(k);
}

const publicApp = (a) => ({
  id: a._id,
  name: a.name,
  version: a.version,
  description: a.description,
  category: a.category,
  author: a.author,
  homepage: a.homepage || null,
  updates: a.updates || null,
  permissions: a.permissions,
  routes: a.routes,
  signer: a.signer ? { keyId: a.signer.keyId } : null,
  // URLs the desktop uses (versioned → cached for good; a new version = new URLs).
  iconUrl: a.icon ? `/bhm-apps/${a._id}/${a.version}/${a.icon}` : null,
  entryUrl: `/bhm-apps/${a._id}/${a.version}/${a.entry}`,
  installedBy: a.installedBy,
  installedAt: a.installedAt,
  updatedAt: a.updatedAt || null,
});

async function list() {
  return (await col().find({}).sort({ name: 1 }).toArray()).map(publicApp);
}

/** Step 1: check an uploaded package → a preview + a token to install it with. */
async function inspect(buf, by) {
  sweep();
  const u = updates();
  const r = pkg.inspect(buf, { behemothVersion: u.currentVersion(), cmpVersion: u.cmpVersion });
  const m = r.manifest;
  const old = await col().findOne({ _id: m.id });
  let update = null;
  if (old) {
    // The same developer: the same key (or both unsigned).
    const same = old.signer ? r.signer?.keyId === old.signer.keyId && r.signer.publicKey === old.signer.publicKey : !r.signer;
    if (!same) throw httpError(409, old.signer ? `${m.name} is installed signed by key ${old.signer.keyId} — this package ${r.signer ? `is signed by ANOTHER key (${r.signer.keyId})` : 'is unsigned'}. Uninstall the old one first if you trust the new one.` : `${m.name} is installed unsigned — this package is signed. Uninstall the old one first.`, 'OTHER_KEY');
    if (u.cmpVersion(m.version, old.version) < 0) throw httpError(409, `${m.name} ${old.version} is installed — ${m.version} is older (no downgrades).`, 'DOWNGRADE');
    update = { from: old.version, newPermissions: m.permissions.filter((p) => !old.permissions.includes(p)) };
  }
  const token = crypto.randomBytes(18).toString('base64url');
  pending.set(token, { at: Date.now(), inspected: r, by });
  return {
    token,
    app: { ...m, signer: r.signer ? { keyId: r.signer.keyId, comment: r.signer.comment } : null },
    permissions: m.permissions.map((p) => ({ name: p, means: pkg.PERMISSIONS[p] || (pkg.LOGS_RE.test(p) ? `Read the logs of the site "${p.slice('logs:read:'.length)}".` : p) })),
    files: r.files.size,
    size: r.size,
    unpacked: r.unpacked,
    digest: r.digest,
    update,
    warnings: r.signer ? [] : ['UNSIGNED: nobody vouches for this package. Install it only if you built it yourself or trust where it came from.'],
  };
}

/** Write a version's files (to a temporary folder, then renamed into place). */
function writeFiles(id, version, files) {
  const dir = path.join(root(), id, version);
  const tmp = `${dir}.part-${crypto.randomBytes(4).toString('hex')}`;
  fs.mkdirSync(tmp, { recursive: true, mode: 0o750 });
  for (const [name, data] of files) {
    const f = path.join(tmp, name);
    // Paths were checked (package.js); this is the belt to those braces.
    if (!f.startsWith(`${tmp}${path.sep}`)) throw httpError(400, 'Package: a path escapes its folder.');
    fs.mkdirSync(path.dirname(f), { recursive: true, mode: 0o750 });
    fs.writeFileSync(f, data, { mode: 0o640, flag: 'wx' });
  }
  fs.rmSync(dir, { recursive: true, force: true });
  fs.renameSync(tmp, dir);
}

/** Step 2: install (or update) what step 1 checked. */
async function install(token, by) {
  sweep();
  const p = pending.get(String(token || ''));
  if (!p) throw httpError(410, 'That upload expired (15 minutes) — choose the file again.', 'EXPIRED');
  pending.delete(String(token));
  const { manifest: m, files, signer, digest, size } = p.inspected;
  const old = await col().findOne({ _id: m.id });
  writeFiles(m.id, m.version, files);
  const doc = { updates: m.updates || null, name: m.name, version: m.version, description: m.description, category: m.category, icon: m.icon, entry: m.entry, author: m.author, homepage: m.homepage, minBehemoth: m.minBehemoth, permissions: m.permissions, routes: m.routes, signer: signer ? { keyId: signer.keyId, publicKey: signer.publicKey } : null, digest, size };
  if (old) await col().updateOne({ _id: m.id }, { $set: { ...doc, updatedBy: by, updatedAt: new Date() } });
  else await col().insertOne({ _id: m.id, ...doc, installedBy: by, installedAt: new Date() });
  // The old version's files go once the new ones are in place.
  if (old && old.version !== m.version) fs.rmSync(path.join(root(), m.id, old.version), { recursive: true, force: true });
  require('./updates').forget(); // the Updates card shows the new version
  log.info(`${by}: ${old ? `updated ${m.id} ${old.version} → ${m.version}` : `installed ${m.id} ${m.version}`}${signer ? ` (signed, key ${signer.keyId})` : ' (UNSIGNED)'}`);
  return { app: publicApp({ _id: m.id, ...doc, installedBy: old?.installedBy || by, installedAt: old?.installedAt || new Date() }), auditNote: `${old ? `updated ${m.id} ${old.version} → ${m.version}` : `installed ${m.id} ${m.version}`}${signer ? ` signed ${signer.keyId}` : ' UNSIGNED'}` };
}

async function remove(id, by) {
  const a = await col().findOne({ _id: String(id) });
  if (!a) throw httpError(404, 'No such app.');
  await col().deleteOne({ _id: a._id });
  await db.getClient().db().collection('customAppStorage').deleteMany({ app: a._id }); // its storage (slice 2)
  fs.rmSync(path.join(root(), a._id), { recursive: true, force: true });
  log.info(`${by}: removed ${a._id} ${a.version}`);
  return { name: a.name, auditNote: `removed ${a._id} ${a.version}` };
}

// -----------------------------------------------------------------------------
// Serving the files — sandboxed
// -----------------------------------------------------------------------------
/**
 * The policy every custom-app file is served with:
 *   sandbox allow-scripts   an opaque origin: no cookies, no storage of
 *                           Behemoth's, no same-origin access to anything
 *   default-src 'none'      nothing at all, except:
 *   script/style/img/font from the package itself ('self'), inline styles
 *   (frameworks set style attributes), data: images
 *   connect-src 'none'      no fetch / XHR / WebSocket — the bridge only
 *   frame-ancestors 'self'  only Behemoth may show it
 */
const APP_CSP = ["sandbox allow-scripts", "default-src 'none'", "script-src 'self'", "style-src 'self' 'unsafe-inline'", "img-src 'self' data: blob:", "font-src 'self'", "connect-src 'none'", "media-src 'self'", "form-action 'none'", "base-uri 'none'", "frame-ancestors 'self'"].join('; ');

const installed = new Map(); // id → version (cached a few seconds — every file request asks)
let cachedAt = 0;
async function versionOf(id) {
  if (Date.now() - cachedAt > 5000) {
    installed.clear();
    for (const a of await col().find({}, { projection: { version: 1 } }).toArray()) installed.set(a._id, a.version);
    cachedAt = Date.now();
  }
  return installed.get(id) || null;
}
const forget = () => {
  cachedAt = 0;
};

/** Express handler: GET /bhm-apps/:id/:version/<file>. */
async function serve(req, res) {
  // Express 5: /bhm-apps/{*splat} → splat = the decoded parts [id, version, ...file].
  const parts = Array.isArray(req.params?.splat) ? req.params.splat.map(String) : [];
  const [id, version, ...rest] = parts;
  const name = rest.join('/');
  const notFound = () => res.status(404).type('text/plain').send('Not found');
  if (!id || !version || !name || (await versionOf(id)) !== version) return notFound();
  const mime = pkg.mimeOf(name);
  if (!mime || name.split('/').some((x) => x === '..' || x === '.' || x === '' || x.includes('\0'))) return notFound();
  const base = path.join(root(), id, version);
  const file = path.join(base, name);
  if (!file.startsWith(`${base}${path.sep}`)) return notFound();
  let data;
  try {
    const st = fs.lstatSync(file);
    if (!st.isFile()) return notFound();
    data = fs.readFileSync(file);
  } catch {
    return notFound();
  }
  res.set({
    'Content-Type': mime,
    'Content-Security-Policy': APP_CSP,
    'X-Content-Type-Options': 'nosniff',
    // The sandboxed page has an opaque origin, so ITS requests for its own
    // scripts are cross-origin: allowed (these are static files, no secrets).
    'Access-Control-Allow-Origin': '*',
    'Cross-Origin-Resource-Policy': 'cross-origin',
    'Referrer-Policy': 'no-referrer',
    'Cache-Control': 'private, max-age=31536000, immutable', // versioned path
  });
  return res.send(data);
}

module.exports = { list, inspect, install, remove, serve, forget, root, APP_CSP };
