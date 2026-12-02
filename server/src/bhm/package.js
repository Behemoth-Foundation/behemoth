/**
 * =============================================================================
 * bhm/package.js — Is this .bhm package acceptable? (Phase 19)
 * =============================================================================
 * A .bhm package is a zip (bhm/zip.js reads it, strictly):
 *
 *   bhm.json     the config (checked against the rules below)
 *   index.html   the entry (bhm.json "entry")
 *   app/…  assets/…   compiled JS, CSS, images, fonts, JSON
 *   PUBLICKEY    optional: the developer's minisign public key
 *   SIGNATURE    optional: their minisign signature of the FILE LIST (below)
 *
 * THE SIGNATURE covers a list of every file except SIGNATURE itself, one
 * line each — "<sha-256 hex>  <path>\n", sorted by path — so changing,
 * adding or removing any file breaks it. `bhm pack` (Phase 19, later slice)
 * writes it; minisign itself can too (`minisign -S -m FILES`).
 * A signed package shows its key id (and author); an unsigned one is allowed
 * for your own apps, with a loud warning. Updates must come with the SAME
 * key (bhm/index.js).
 *
 * THE RULES (anything else is refused, with the reason):
 *   - paths: relative, "/"-separated, no "..", no "." parts, no backslash,
 *     no NUL / control characters, at most 8 folders deep, 200 characters
 *   - only these file types: html js mjs css json svg png jpg jpeg webp
 *     woff2 (+ the two signature files) — and each is served with exactly
 *     its own MIME type
 *   - at most 500 files, 20 MB unpacked, 5 MB per file
 *   - bhm.json: see checkManifest()
 *
 *   inspect(buffer) → { manifest, files: Map(path → Buffer), signer, digest }
 * =============================================================================
 */

const crypto = require('node:crypto');
const path = require('node:path');
const { readZip } = require('./zip');
const minisign = require('../../../ops-helper/minisign');

const bad = (m) => Object.assign(new Error(m), { status: 400, code: 'BAD_PACKAGE' });

const LIMITS = { maxFiles: 500, maxTotal: 20 * 1024 * 1024, maxFile: 5 * 1024 * 1024, maxPacked: 10 * 1024 * 1024 };

/** Allowed file types → the exact Content-Type they're served with. */
const MIME = {
  html: 'text/html; charset=utf-8',
  js: 'text/javascript; charset=utf-8',
  mjs: 'text/javascript; charset=utf-8',
  css: 'text/css; charset=utf-8',
  json: 'application/json; charset=utf-8',
  svg: 'image/svg+xml',
  png: 'image/png',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  webp: 'image/webp',
  woff2: 'font/woff2',
};
const SPECIAL = new Set(['SIGNATURE', 'PUBLICKEY']);

/** What each permission lets an app do — shown at install (like phone app permissions). */
const PERMISSIONS = {
  'sites:read': 'See the list of sites (names, addresses, health) — never their secrets.',
  'uptime:read': 'See the Uptime monitors and whether they are up.',
  'notify:send': 'Send notifications through your Notifications channels.',
  storage: 'Keep its own small settings store in Behemoth.',
  openApp: 'Open other apps (Behemoth\'s windows) on your desktop.',
  theme: 'Follow your theme (light / dark / glass).',
};
// logs:read:<site slug> — the logs of ONE site, named in the permission.
const LOGS_RE = /^logs:read:[a-z0-9][a-z0-9-]{0,62}$/;

const ID_RE = /^[a-z][a-z0-9-]{0,62}(\.[a-z0-9][a-z0-9-]{0,62}){1,5}$/; // reverse-DNS: com.example.weather
const VERSION_RE = /^\d{1,4}\.\d{1,4}\.\d{1,6}(-[0-9A-Za-z.]{1,40})?$/;
const ROUTE_RE = /^\/[a-z0-9/_-]{0,60}$/;
const CATEGORIES = ['Sites', 'Server', 'Security', 'Data', 'Tools', 'Custom'];

function cleanPath(name) {
  const n = String(name);
  if (!n || n.length > 200) throw bad(`Package: a file name is empty or too long (${n.slice(0, 60)}).`);
  // eslint-disable-next-line no-control-regex
  if (/[\x00-\x1f\x7f\\]/.test(n) || n.startsWith('/') || /^[A-Za-z]:/.test(n)) throw bad(`Package: ${n.slice(0, 80)} — paths are relative, with "/" only.`);
  const parts = n.split('/');
  if (parts.some((x) => x === '' || x === '.' || x === '..')) throw bad(`Package: ${n.slice(0, 80)} — ".." and empty path parts are not allowed.`);
  if (parts.length > 9) throw bad(`Package: ${n.slice(0, 80)} is nested too deep.`);
  if (SPECIAL.has(n)) return n;
  const ext = path.extname(n).slice(1).toLowerCase();
  if (!MIME[ext]) throw bad(`Package: ${n.slice(0, 80)} — .${ext || '(none)'} files aren't allowed (html, js, css, json, svg, png, jpg, webp, woff2).`);
  return n;
}

const str = (v, max, what) => {
  const s = typeof v === 'string' ? v.trim() : '';
  if (!s) throw bad(`bhm.json: "${what}" is missing.`);
  if (s.length > max) throw bad(`bhm.json: "${what}" is longer than ${max} characters.`);
  // eslint-disable-next-line no-control-regex
  if (/[\x00-\x1f\x7f]/.test(s)) throw bad(`bhm.json: "${what}" has control characters.`);
  return s;
};

/** bhm.json → the clean manifest (unknown keys refused: nothing passes unchecked). */
function checkManifest(raw, files, behemothVersion, cmpVersion) {
  let m;
  try {
    m = JSON.parse(raw.toString('utf8'));
  } catch {
    throw bad('bhm.json is not valid JSON.');
  }
  if (!m || typeof m !== 'object' || Array.isArray(m)) throw bad('bhm.json must be an object.');
  const known = new Set(['id', 'name', 'version', 'description', 'category', 'icon', 'entry', 'author', 'minBehemoth', 'permissions', 'routes', 'homepage', 'updates']);
  for (const k of Object.keys(m)) if (!known.has(k)) throw bad(`bhm.json: unknown key "${k}".`);
  const id = str(m.id, 120, 'id');
  if (!ID_RE.test(id)) throw bad('bhm.json: "id" is reverse-DNS, lower case — like com.example.weather.');
  const version = str(m.version, 60, 'version');
  if (!VERSION_RE.test(version)) throw bad('bhm.json: "version" looks like 1.2.3.');
  const entry = str(m.entry || 'index.html', 200, 'entry');
  if (!files.has(entry) || !entry.endsWith('.html')) throw bad(`bhm.json: the entry ${entry} isn't an .html file in the package.`);
  const icon = m.icon ? str(m.icon, 200, 'icon') : null;
  if (icon && (!files.has(icon) || !/\.(svg|png|webp)$/i.test(icon))) throw bad(`bhm.json: the icon ${icon} isn't an svg / png / webp in the package.`);
  const category = m.category ? str(m.category, 20, 'category') : 'Custom';
  if (!CATEGORIES.includes(category)) throw bad(`bhm.json: "category" is one of ${CATEGORIES.join(', ')}.`);
  if (m.minBehemoth != null) {
    const min = str(m.minBehemoth, 40, 'minBehemoth');
    if (!VERSION_RE.test(min)) throw bad('bhm.json: "minBehemoth" looks like 0.2.0.');
    if (cmpVersion(behemothVersion, min) < 0) throw bad(`This app needs Behemoth ${min} or newer (this is ${behemothVersion}).`);
  }
  const permissions = [];
  if (m.permissions != null && !Array.isArray(m.permissions)) throw bad('bhm.json: "permissions" is a list.');
  for (const p of (m.permissions || []).slice(0, 30)) {
    const s = String(p);
    if (!PERMISSIONS[s] && !LOGS_RE.test(s)) throw bad(`bhm.json: unknown permission "${s.slice(0, 60)}".`);
    if (!permissions.includes(s)) permissions.push(s);
  }
  const routes = [];
  if (m.routes != null && !Array.isArray(m.routes)) throw bad('bhm.json: "routes" is a list.');
  for (const r of (m.routes || []).slice(0, 20)) {
    const p = str(r?.path, 61, 'routes[].path');
    if (!ROUTE_RE.test(p)) throw bad(`bhm.json: route ${p} — like /forecast (a-z, 0-9, / _ -).`);
    routes.push({ path: p, title: str(r.title, 60, 'routes[].title'), description: r.description ? str(r.description, 200, 'routes[].description') : '' });
  }
  let homepage = null;
  if (m.homepage) {
    homepage = str(m.homepage, 200, 'homepage');
    if (!/^https:\/\/[^\s]+$/.test(homepage)) throw bad('bhm.json: "homepage" is an https:// address.');
  }
  // Where newer versions are published (bhm/updates.js) — https only.
  let updates = null;
  if (m.updates) {
    updates = str(m.updates, 300, 'updates');
    if (!/^https:\/\/[^\s]+$/.test(updates)) throw bad('bhm.json: "updates" is an https:// address.');
  }
  return { id, updates, name: str(m.name, 40, 'name'), version, description: m.description ? str(m.description, 200, 'description') : '', category, icon, entry, author: m.author ? str(m.author, 80, 'author') : '', minBehemoth: m.minBehemoth || null, permissions, routes, homepage };
}

/** The list the signature covers: "<sha256>  <path>\n" for every file but SIGNATURE, sorted. */
function fileList(files) {
  return [...files.keys()]
    .filter((n) => n !== 'SIGNATURE')
    .sort()
    .map((n) => `${crypto.createHash('sha256').update(files.get(n)).digest('hex')}  ${n}\n`)
    .join('');
}

/** A package (Buffer) → what it is, or a clear refusal. */
function inspect(buf, { behemothVersion = '0.0.0', cmpVersion = () => 0 } = {}) {
  if (!Buffer.isBuffer(buf) || !buf.length) throw bad('Package: the file is empty.');
  if (buf.length > LIMITS.maxPacked) throw bad(`Package: bigger than ${LIMITS.maxPacked / 1048576} MB.`);
  const entries = readZip(buf, LIMITS);
  const files = new Map();
  for (const e of entries) files.set(cleanPath(e.name), e.data);
  if (!files.has('bhm.json')) throw bad('Package: no bhm.json at its top level.');
  const manifest = checkManifest(files.get('bhm.json'), files, behemothVersion, cmpVersion);

  // The developer's signature (optional).
  let signer = null;
  const hasSig = files.has('SIGNATURE');
  const hasKey = files.has('PUBLICKEY');
  if (hasSig !== hasKey) throw bad('Package: SIGNATURE and PUBLICKEY come together (or neither).');
  if (hasSig) {
    try {
      const v = minisign.verify({ publicKey: files.get('PUBLICKEY').toString('utf8'), signature: files.get('SIGNATURE').toString('utf8'), data: Buffer.from(fileList(files), 'utf8') });
      signer = { keyId: v.keyId, publicKey: files.get('PUBLICKEY').toString('utf8').trim(), comment: v.trustedComment.slice(0, 200) };
    } catch (err) {
      // minisign.js speaks of "the release" — say it for a package.
      throw bad(`Package: its signature doesn't check out — the files were changed after signing, or it's damaged (${String(err.message).replace(/release/gi, 'package')}).`);
    }
  }
  const digest = crypto.createHash('sha256').update(buf).digest('hex');
  return { manifest, files, signer, digest, size: buf.length, unpacked: [...files.values()].reduce((n, b) => n + b.length, 0) };
}

const mimeOf = (name) => MIME[path.extname(name).slice(1).toLowerCase()] || null;

module.exports = { inspect, fileList, mimeOf, PERMISSIONS, LOGS_RE, CATEGORIES, LIMITS };
