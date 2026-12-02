/**
 * =============================================================================
 * test/tunnel.test.js — The status tunnel's fixed pieces (Phase 17)
 * =============================================================================
 * ops-helper/tunnel.js: the local listener passes nginx -t and serves ONLY
 * the status files (dot files, paths outside → 404), only on 127.0.0.1;
 * the unit runs cloudflared as a throw-away user with the token from a
 * root-only file (never on its command line); the pinned release has a
 * SHA-256 for both CPUs. Needs Docker for the nginx part (skipped without).
 * =============================================================================
 */

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const R = path.join(__dirname, '..', '..');
const t = require(`${R}/ops-helper/tunnel.js`);
const docker = (...args) => spawnSync('docker', args, { encoding: 'utf8', timeout: 600_000 });

test('Tunnel: the unit + the pin', () => {
  const named = t.tunnelUnit('named');
  assert.match(named, /^DynamicUser=yes$/m);
  assert.match(named, /^EnvironmentFile=\/etc\/behemoth\/cloudflared\.env$/m);
  assert.match(named, /^ExecStart=\/usr\/local\/bin\/cloudflared tunnel --no-autoupdate run$/m, 'no token on the command line');
  const quick = t.tunnelUnit('quick');
  assert.doesNotMatch(quick, /EnvironmentFile/);
  assert.match(quick, /--url http:\/\/127\.0\.0\.1:8099$/m, 'only the local listener');
  for (const arch of ['amd64', 'arm64']) assert.match(t.CLOUDFLARED.sha256[arch], /^[0-9a-f]{64}$/);
  assert.match(t.CLOUDFLARED.url('amd64'), new RegExp(`/download/${t.CLOUDFLARED.version}/cloudflared-linux-amd64$`));
  assert.ok(t.TOKEN_RE.test('eyJhIjoiMTIzNDU2Nzg5MCIsInQiOiJhYmNkZWYiLCJzIjoiWFlaIn0='));
  assert.ok(!t.TOKEN_RE.test('abc; rm -rf /'));
  assert.ok(!t.TOKEN_RE.test('x'.repeat(39)));
});

test('Tunnel: the local listener serves the status files only', { timeout: 600_000 }, (tt) => {
  if (docker('info', '--format', '{{.ServerVersion}}').status !== 0) return tt.skip('Docker is not running');
  if (docker('image', 'inspect', 'behemoth-test-hosting:26').status !== 0) return tt.skip('needs the image from hosting.test.js');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bhm-tunnel-'));
  tt.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  fs.writeFileSync(path.join(dir, 'l.conf'), t.LISTENER_TEXT);
  const r = docker(
    'run', '--rm', '-v', `${dir}/l.conf:/etc/nginx/sites-enabled/l.conf:ro`, 'behemoth-test-hosting:26', 'sh', '-c',
    'mkdir -p /var/www/behemoth-status/shop && echo "<h1>up</h1>" > /var/www/behemoth-status/shop/index.html && echo s > /var/www/behemoth-status/shop/.secret && echo root > /var/www/secret.txt'
      + ' && nginx -t -q && nginx && sleep 0.5'
      + ' && for p in /shop/ /shop/.secret /../secret.txt /secret.txt /etc/passwd; do printf "%s=" "$p"; curl -s -o /dev/null -w "%{http_code} " --path-as-is "http://127.0.0.1:8099$p"; done'
      + ' && printf "outside=" && (curl -s -o /dev/null -m 2 -w "%{http_code}" "http://$(hostname -i | cut -d" " -f1):8099/shop/" || printf refused)',
  );
  assert.equal(r.status, 0, r.stderr);
  const got = Object.fromEntries(r.stdout.trim().split(/\s+/).map((x) => x.split('=')));
  assert.equal(got['/shop/'], '200');
  assert.equal(got['/shop/.secret'], '404', 'dot files never');
  assert.equal(got['/secret.txt'], '404', 'nothing outside the status folder');
  assert.equal(got['/etc/passwd'], '404');
  assert.ok(['400', '404'].includes(got['/../secret.txt']));
  assert.ok(['000refused', 'refused', '000'].includes(got.outside), `only 127.0.0.1: ${got.outside}`);
});
