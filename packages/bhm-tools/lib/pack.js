/**
 * =============================================================================
 * lib/pack.js — `bhm pack`: build, check, zip and sign a custom app
 * =============================================================================
 *   pack({ dir, out?, keyFile?, unsigned?, build? }) → { file, id, version, files, signed, keyId }
 *
 *   1. BUILD: when package.json has a "build" script (the Vite starter does),
 *      `npm run build` runs first (build: false skips it).
 *   2. GATHER: the built folder (dist/) — or, with no build, the project
 *      folder itself minus node_modules, src, dot-files, package files and
 *      old .bhm files. bhm.json always comes from the project folder.
 *   3. CHECK the same rules Behemoth enforces at install (server/src/bhm/
 *      package.js), so a package that packs also installs: relative paths,
 *      only html js mjs css json svg png jpg jpeg webp woff2, no symlinks,
 *      ≤ 500 files / 20 MB / 5 MB per file, bhm.json's entry + icon present.
 *      (Source maps are left out — .map isn't an allowed type.)
 *   4. SIGN (unless unsigned): PUBLICKEY + SIGNATURE over the file list
 *      ("<sha256>  <path>\n", sorted, all but SIGNATURE) with your key
 *      (lib/sign.js). Then zip → <id>-<version>.bhm.
 * =============================================================================
 */

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { zip } = require('./zip');
const sign = require('./sign');

const TYPES = new Set(['html', 'js', 'mjs', 'css', 'json', 'svg', 'png', 'jpg', 'jpeg', 'webp', 'woff2']);
const LIMITS = { files: 500, total: 20 * 1024 * 1024, file: 5 * 1024 * 1024 };
const SKIP = new Set(['node_modules', 'src', 'dist', 'package.json', 'package-lock.json', 'vite.config.js', 'vite.config.mjs', 'README.md', 'bhm.json']);

const fail = (m) => {
  throw new Error(m);
};

/** Every file under `root` (relative "/" paths) — symlinks refused, skips applied at the top. */
function walk(root, { top = false } = {}) {
  const out = [];
  const visit = (dir, rel) => {
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
      if (e.name.startsWith('.')) continue;
      if (top && !rel && (SKIP.has(e.name) || e.name.endsWith('.bhm'))) continue;
      const r = rel ? `${rel}/${e.name}` : e.name;
      const p = path.join(dir, e.name);
      if (e.isSymbolicLink()) fail(`${r} is a symbolic link — a package can't contain one.`);
      if (e.isDirectory()) visit(p, r);
      else if (e.isFile()) out.push(r);
    }
  };
  visit(root, '');
  return out;
}

/** The list the signature covers (= server/src/bhm/package.js fileList). */
function fileList(files) {
  return [...files.keys()]
    .filter((n) => n !== 'SIGNATURE')
    .sort()
    .map((n) => `${crypto.createHash('sha256').update(files.get(n)).digest('hex')}  ${n}\n`)
    .join('');
}

function pack({ dir = process.cwd(), out, keyFile, unsigned = false, build = true, log = () => {} } = {}) {
  const root = path.resolve(dir);
  const mPath = path.join(root, 'bhm.json');
  if (!fs.existsSync(mPath)) fail(`No bhm.json in ${root} — is this a custom app's folder? (bhm new <name> makes one.)`);
  let manifest;
  try {
    manifest = JSON.parse(fs.readFileSync(mPath, 'utf8'));
  } catch (err) {
    fail(`bhm.json isn't valid JSON: ${err.message}`);
  }
  if (!/^[a-z][a-z0-9-]{0,62}(\.[a-z0-9][a-z0-9-]{0,62}){1,5}$/.test(String(manifest.id || ''))) fail('bhm.json: "id" is reverse-DNS, lower case — like com.example.weather.');
  if (!/^\d{1,4}\.\d{1,4}\.\d{1,6}(-[0-9A-Za-z.]{1,40})?$/.test(String(manifest.version || ''))) fail('bhm.json: "version" looks like 1.2.3.');

  // 1. Build
  const pj = fs.existsSync(path.join(root, 'package.json')) ? JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8')) : null;
  if (build && pj?.scripts?.build) {
    log('Building (npm run build)…');
    const r = spawnSync(process.platform === 'win32' ? 'npm.cmd' : 'npm', ['run', 'build'], { cwd: root, stdio: 'inherit' });
    if (r.status !== 0) fail('The build failed (npm run build).');
  }

  // 2. Gather
  const from = fs.existsSync(path.join(root, 'dist')) ? path.join(root, 'dist') : root;
  const names = walk(from, { top: from === root }).filter((n) => !n.endsWith('.map') && n !== 'bhm.json');
  const files = new Map([['bhm.json', Buffer.from(`${JSON.stringify(manifest, null, 2)}\n`)]]);
  let total = 0;
  for (const n of names) {
    const ext = path.extname(n).slice(1).toLowerCase();
    if (!TYPES.has(ext)) fail(`${n}: .${ext || '(none)'} files can't go in a package (html, js, css, json, svg, png, jpg, webp, woff2).`);
    if (n.split('/').length > 9) fail(`${n} is nested too deep.`);
    const data = fs.readFileSync(path.join(from, n));
    if (data.length > LIMITS.file) fail(`${n} is bigger than 5 MB.`);
    total += data.length;
    files.set(n, data);
  }
  if (files.size > LIMITS.files) fail(`${files.size} files — the limit is ${LIMITS.files}.`);
  if (total > LIMITS.total) fail('More than 20 MB unpacked.');
  const entry = manifest.entry || 'index.html';
  if (!files.has(entry)) fail(`bhm.json's entry ${entry} isn't in the package (built into ${path.relative(root, from) || '.'}?).`);
  if (manifest.icon && !files.has(manifest.icon)) fail(`bhm.json's icon ${manifest.icon} isn't in the package (Vite: put it in public/${manifest.icon}).`);

  // 3. Sign
  let keyId = null;
  if (!unsigned) {
    const kf = keyFile || sign.defaultKeyFile();
    if (!fs.existsSync(kf)) fail(`No signing key at ${kf} — run "bhm keygen" once (and keep the key safe), or pack with --unsigned for your own use.`);
    const key = sign.load(kf);
    files.set('PUBLICKEY', Buffer.from(key.publicKey));
    files.set('SIGNATURE', Buffer.from(key.sign(Buffer.from(fileList(files)), `${manifest.id} ${manifest.version}`)));
    keyId = key.keyId;
  }

  // 4. Zip
  const file = path.resolve(out || path.join(root, `${manifest.id}-${manifest.version}.bhm`));
  fs.writeFileSync(file, zip([...files].map(([name, data]) => ({ name, data }))));
  return { file, id: manifest.id, version: manifest.version, files: files.size, bytes: fs.statSync(file).size, signed: !unsigned, keyId };
}

module.exports = { pack, fileList, walk };
