/**
 * =============================================================================
 * test/pack.test.js — `bhm keygen` / `bhm new` / `bhm pack`
 * =============================================================================
 * What bhm pack makes must pass Behemoth's OWN install checks
 * (server/src/bhm/package.js inspect — the same file Behemoth runs), signed
 * with the right key id. Plus: refusals (a symlink, a wrong file type, a
 * missing entry / icon, no key), .map files left out, the same files → the
 * same bytes, keygen never overwrites. The template is built for real (npm
 * install of its pinned versions) when npm can reach its registry.
 * =============================================================================
 */

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { pack } = require('../lib/pack');
const sign = require('../lib/sign');
const { scaffold } = require('../lib/new');

const R = path.join(__dirname, '..', '..', '..');
const server = require(path.join(R, 'server', 'src', 'bhm', 'package.js'));
const behemoth = { behemothVersion: '99.0.0', cmpVersion: (a, b) => (a === b ? 0 : a > b ? 1 : -1) };

function app(dir, manifest = {}) {
  fs.mkdirSync(path.join(dir, 'assets'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'bhm.json'), JSON.stringify({ id: 'com.example.hello', name: 'Hello', version: '1.0.0', icon: 'assets/icon.svg', permissions: ['storage'], ...manifest }));
  fs.writeFileSync(path.join(dir, 'index.html'), '<!doctype html><script src="/bhm/sdk.js"></script><script src="app.js"></script>');
  fs.writeFileSync(path.join(dir, 'app.js'), 'bhm.ready.then(() => {});');
  fs.writeFileSync(path.join(dir, 'app.js.map'), '{}');
  fs.writeFileSync(path.join(dir, 'assets', 'icon.svg'), '<svg xmlns="http://www.w3.org/2000/svg"/>');
  fs.writeFileSync(path.join(dir, 'README.md'), 'not packed');
}

test('bhm keygen + pack → a package Behemoth accepts, signed by that key', (t) => {
  const work = fs.mkdtempSync(path.join(os.tmpdir(), 'bhm-pack-'));
  t.after(() => fs.rmSync(work, { recursive: true, force: true }));
  const key = path.join(work, 'key.json');
  const k = sign.keygen(key);
  assert.match(k.keyId, /^[0-9A-F]{16}$/);
  assert.equal(fs.statSync(key).mode & 0o777, 0o600, 'the key file is private');
  assert.throws(() => sign.keygen(key), /already exists/, 'never overwrites a key');

  const dir = path.join(work, 'hello');
  app(dir);
  const r = pack({ dir, keyFile: key });
  assert.equal(r.signed, true);
  const insp = server.inspect(fs.readFileSync(r.file), behemoth);
  assert.equal(insp.signer.keyId, k.keyId, "Behemoth sees the developer's key");
  assert.deepEqual([...insp.files.keys()].sort(), ['PUBLICKEY', 'SIGNATURE', 'app.js', 'assets/icon.svg', 'bhm.json', 'index.html'], 'no .map, no README');
  // Deterministic: the same files → the same bytes (Ed25519 signatures are deterministic too).
  const again = pack({ dir, keyFile: key, out: path.join(work, 'again.bhm') });
  assert.ok(fs.readFileSync(r.file).equals(fs.readFileSync(again.file)));

  // Unsigned
  const u = pack({ dir, unsigned: true, out: path.join(work, 'u.bhm') });
  assert.equal(server.inspect(fs.readFileSync(u.file), behemoth).signer, null);
});

test('bhm pack refuses what Behemoth would refuse', (t) => {
  const work = fs.mkdtempSync(path.join(os.tmpdir(), 'bhm-pack-'));
  t.after(() => fs.rmSync(work, { recursive: true, force: true }));
  const mk = (name, manifest) => {
    const d = path.join(work, name);
    app(d, manifest);
    return d;
  };
  assert.throws(() => pack({ dir: path.join(work, 'nothing-here') }), /No bhm\.json/);
  const sh = mk('sh');
  fs.writeFileSync(path.join(sh, 'run.sh'), 'rm -rf /');
  assert.throws(() => pack({ dir: sh, unsigned: true }), /\.sh files can't go in a package/);
  const ln = mk('ln');
  fs.symlinkSync('/etc/passwd', path.join(ln, 'assets', 'passwd.js'));
  assert.throws(() => pack({ dir: ln, unsigned: true }), /symbolic link/);
  assert.throws(() => pack({ dir: mk('entry', { entry: 'main.html' }), unsigned: true }), /entry main\.html isn't in the package/);
  assert.throws(() => pack({ dir: mk('icon', { icon: 'assets/nope.svg' }), unsigned: true }), /icon assets\/nope\.svg/);
  assert.throws(() => pack({ dir: mk('id', { id: 'Not An Id' }), unsigned: true }), /reverse-DNS/);
  assert.throws(() => pack({ dir: mk('nokey'), keyFile: path.join(work, 'missing.json') }), /bhm keygen/);
});

test('bhm new → npm install → bhm pack: the Vite + React starter builds and installs', { timeout: 240_000 }, (t) => {
  const work = fs.mkdtempSync(path.join(os.tmpdir(), 'bhm-new-'));
  t.after(() => fs.rmSync(work, { recursive: true, force: true }));
  const r = scaffold({ dir: path.join(work, 'board'), id: 'com.example.board', name: 'Board' });
  assert.equal(JSON.parse(fs.readFileSync(path.join(r.dir, 'bhm.json'), 'utf8')).id, 'com.example.board');
  assert.ok(fs.existsSync(path.join(r.dir, '.gitignore')));
  const i = spawnSync('npm', ['install', '--no-audit', '--no-fund', '--prefer-offline', '--loglevel=error'], { cwd: r.dir, encoding: 'utf8', timeout: 180_000 });
  if (i.status !== 0) return t.skip(`npm install failed (offline?): ${(i.stderr || '').slice(-200)}`);
  const p = pack({ dir: r.dir, unsigned: true });
  const insp = server.inspect(fs.readFileSync(p.file), behemoth);
  const html = insp.files.get('index.html').toString();
  assert.match(html, /src="\/bhm\/sdk\.js"/, 'the SDK is loaded from Behemoth, not bundled');
  assert.match(html, /href="\/bhm\/ui\.css"/);
  assert.match(html, /src="\.\/assets\/index-[\w-]+\.js"/, 'relative URLs (served under /bhm-apps/<id>/<version>/)');
  assert.ok(insp.files.has('assets/icon.svg'));
  assert.deepEqual(insp.manifest.routes.map((x) => x.path), ['/components']);
});
