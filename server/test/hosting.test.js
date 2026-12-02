/**
 * =============================================================================
 * test/hosting.test.js — Phase 16: a site's web server from FIELDS
 * =============================================================================
 * 1. clean(): what the wizard may send — bad domains, paths with odd
 *    characters, system folders, shell characters in the app command, root
 *    as the app user, Let's Encrypt without the terms… are refused.
 * 2. The RUNNER (ops-helper/hosting.js) as root in a throwaway Debian
 *    container with nginx: a static site (dot files → 404), a single-page
 *    app, an app behind a reverse proxy (a WebSocket-ready map), PHP (apt
 *    installs PHP-FPM), HTTPS with a pasted origin certificate, a config
 *    nginx refuses is ROLLED BACK (nothing else breaks), and remove.
 * Needs Docker for part 2 (skipped without it). No MongoDB needed.
 * =============================================================================
 */

const { test } = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const R = path.join(__dirname, '..', '..');
const hosting = require(`${R}/ops-helper/hosting.js`);
const IMAGE = 'behemoth-test-hosting:26';
const NAME = `bhm-test-hosting-${process.pid}`;
const docker = (...args) => spawnSync('docker', args, { encoding: 'utf8', timeout: 900_000 });

const base = { slug: 'shop', name: 'Shop', domain: 'shop.example.test', type: 'static', root: '/srv/shop', https: 'none' };

test('Hosting: clean() refuses what it must', () => {
  const bad = (patch, re) => assert.throws(() => hosting.clean({ ...base, ...patch }), re, JSON.stringify(patch));
  bad({ domain: '' }, /domain/);
  bad({ domain: 'not a domain' }, /domain/);
  bad({ slug: '../x' }, /slug/);
  bad({ type: 'cgi' }, /pick/);
  bad({ root: '/srv/shop; evil' }, /letters, digits/);
  bad({ root: '/srv/sh op' }, /letters, digits/);
  bad({ root: '/etc' }, /system folder/);
  bad({ root: '/etc/nginx' }, /can't be served/);
  bad({ root: '/srv/../etc' }, /letters, digits/);
  bad({ webRoot: '../../etc' }, /inside the site's folder/);
  bad({ type: 'proxy', port: 80 }, /1024 to 65535/);
  bad({ type: 'proxy', port: 3000, app: { command: 'node server.js', user: 'shop' } }, /full path/);
  bad({ type: 'proxy', port: 3000, app: { command: '/usr/bin/node server.js; rm -rf /', user: 'shop' } }, /plain words/);
  bad({ type: 'proxy', port: 3000, app: { command: '/usr/bin/node $HOME', user: 'shop' } }, /plain words/);
  bad({ type: 'proxy', port: 3000, app: { command: '/usr/bin/node %h', user: 'shop' } }, /plain words/);
  bad({ type: 'proxy', port: 3000, app: { command: '/usr/bin/node s.js', user: 'root' } }, /never root/);
  bad({ type: 'proxy', port: 3000, app: { command: '/usr/bin/node s.js', user: 'shop', envFile: '/etc/passwd' } }, /can't be served|inside the site's folder/);
  bad({ https: 'letsencrypt', email: 'me@example.com' }, /Subscriber Agreement/);
  bad({ https: 'letsencrypt', email: 'nope', agree: true }, /email/);
  // Fine ones.
  const s = hosting.clean({ ...base, webRoot: 'public', www: true, spa: true });
  assert.equal(s.docroot, '/srv/shop/public');
  assert.equal(s.www, true);
  assert.equal(hosting.clean({ ...base, domain: 'www.shop.example.test', www: true }).www, false, 'no www.www.');
  const p = hosting.clean({ ...base, type: 'proxy', port: 3000, app: { command: '/usr/bin/node server.js --port=3000', user: 'shop', envFile: '/srv/shop/.env' } });
  assert.deepEqual(p.app, { argv: ['/usr/bin/node', 'server.js', '--port=3000'], user: 'shop', cwd: '/srv/shop', envFile: '/srv/shop/.env' });
  assert.match(hosting.renderUnit(p), /^User=shop$/m);
  assert.match(hosting.renderUnit(p), /^EnvironmentFile=-\/srv\/shop\/\.env$/m);
  const le = hosting.render(hosting.clean({ ...base, https: 'letsencrypt', email: 'me@example.com', agree: true }));
  assert.match(le, /return 301 https/);
  assert.match(le, /ssl_certificate \/etc\/letsencrypt\/live\/behemoth-site-shop\/fullchain\.pem;/);
  const acme = hosting.render(hosting.clean({ ...base, https: 'letsencrypt', email: 'me@example.com', agree: true }), { stage: 'acme' });
  assert.doesNotMatch(acme, /443/, 'the ACME stage is plain HTTP only');
});

test('Hosting: the runner sets sites up as root (nginx in a container)', { timeout: 900_000 }, async (t) => {
  if (docker('info', '--format', '{{.ServerVersion}}').status !== 0) return t.skip('Docker is not running');
  if (docker('image', 'inspect', IMAGE).status !== 0) {
    const b = spawnSync('docker', ['build', '-t', IMAGE, '-'], { input: 'FROM node:26-trixie-slim\nRUN apt-get update && apt-get install -y --no-install-recommends nginx openssl curl ca-certificates && rm -rf /var/lib/apt/lists/* && rm -f /etc/nginx/sites-enabled/default\n', encoding: 'utf8', timeout: 600_000 });
    if (b.status !== 0) return t.skip(`couldn't build the test image: ${b.stderr.slice(-300)}`);
  }
  const run = docker('run', '-d', '--rm', '--name', NAME, '-v', `${R}/ops-helper:/h:ro`, IMAGE, 'sh', '-c', 'nginx && sleep 3600');
  assert.equal(run.status, 0, run.stderr);
  t.after(() => docker('rm', '-f', NAME));
  const sh = (cmd) => docker('exec', NAME, 'sh', '-c', cmd);
  const job = (op, spec) => {
    const r = docker('exec', '-e', `BHM_HOSTING=${JSON.stringify({ op, spec })}`, NAME, 'node', '/h/hosting.js');
    sh('sleep 0.6'); // `nginx -s reload` returns before the new workers answer
    const events = r.stdout
      .split('\n')
      .filter(Boolean)
      .map((l) => JSON.parse(l));
    return { code: r.status, events, result: events.find((e) => e.t === 'result'), error: events.find((e) => e.t === 'error')?.msg };
  };
  const get = (host, p = '/', scheme = 'http') => sh(`curl -sk -o /tmp/body -w '%{http_code}' --resolve ${host}:${scheme === 'https' ? 443 : 80}:127.0.0.1 ${scheme}://${host}${p}; echo; cat /tmp/body`).stdout;

  // Static, with its web folder; dot files are never served.
  sh('mkdir -p /srv/shop/public && echo "<h1>shop</h1>" > /srv/shop/public/index.html && echo SECRET=1 > /srv/shop/public/.env');
  let r = job('apply', { ...base, webRoot: 'public', www: true });
  assert.equal(r.code, 0, JSON.stringify(r.events));
  assert.equal(r.result.accessLog, '/var/log/nginx/behemoth-site-shop.access.log');
  assert.match(get('shop.example.test'), /^200\n<h1>shop<\/h1>/);
  assert.match(get('www.shop.example.test'), /^200\n<h1>shop/, 'www too');
  assert.match(get('shop.example.test', '/.env'), /^404/, '.env is never served');
  assert.match(get('shop.example.test', '/nope'), /^404/);
  // The same site as a single-page app: unknown paths → index.html.
  r = job('apply', { ...base, webRoot: 'public', spa: true });
  assert.equal(r.code, 0, JSON.stringify(r.events));
  assert.match(get('shop.example.test', '/some/route'), /^200\n<h1>shop/);
  assert.match(get('shop.example.test', '/.env'), /^404/);

  // An app on a port behind the reverse proxy.
  sh(`mkdir -p /srv/api && node -e "require('http').createServer((q,s)=>s.end('api:'+q.headers['x-forwarded-proto']+':'+q.headers.host)).listen(3999,'127.0.0.1')" >/dev/null 2>&1 &`);
  r = job('apply', { slug: 'api', name: 'API', domain: 'api.example.test', type: 'proxy', port: 3999, root: '/srv/api', https: 'none' });
  assert.equal(r.code, 0, JSON.stringify(r.events));
  await new Promise((res) => setTimeout(res, 300));
  assert.match(get('api.example.test'), /^200\napi:http:api\.example\.test/, 'proxied with the forwarded headers');
  assert.match(get('shop.example.test'), /^200/, 'the other site still works');

  // HTTPS with a pasted origin certificate (the helper writes these files).
  sh('mkdir -p /etc/behemoth/site-certs && openssl req -x509 -newkey ec -pkeyopt ec_paramgen_curve:prime256v1 -nodes -days 30 -subj /CN=api.example.test -keyout /etc/behemoth/site-certs/api.key -out /etc/behemoth/site-certs/api.crt 2>/dev/null && chmod 600 /etc/behemoth/site-certs/*');
  r = job('apply', { slug: 'api', name: 'API', domain: 'api.example.test', type: 'proxy', port: 3999, root: '/srv/api', https: 'cloudflare' });
  assert.equal(r.code, 0, JSON.stringify(r.events));
  assert.equal(r.result.certificate.mode, 'cloudflare');
  assert.ok(new Date(r.result.certificate.expires) > new Date(), 'its expiry is read');
  assert.match(get('api.example.test'), /^301/, 'HTTP → HTTPS');
  assert.match(get('api.example.test', '/', 'https'), /^200\napi:https:/);
  const missing = job('apply', { slug: 'blog', name: 'Blog', domain: 'blog.example.test', type: 'static', root: '/srv/shop', https: 'cloudflare' });
  assert.match(missing.error, /origin certificate is missing/);

  // nginx refuses → rolled back; every other site keeps working.
  const before = sh('cat /etc/nginx/sites-available/behemoth-site-shop.conf').stdout;
  sh('mkdir -p /srv/shop/public && ln -s /srv/shop /srv/shoplink');
  sh("printf 'server { listen 80; server_name shop.example.test; return 200; }\\n' > /etc/nginx/conf.d/clash.conf"); // harmless clash = warning only
  sh("printf 'this is not nginx config;\\n' > /etc/nginx/conf.d/zz-broken.conf");
  r = job('apply', { ...base, webRoot: 'public', https: 'none', www: true });
  assert.notEqual(r.code, 0);
  assert.match(r.error, /previous one is back/);
  assert.equal(sh('cat /etc/nginx/sites-available/behemoth-site-shop.conf').stdout, before, 'the previous file is back');
  r = job('apply', { slug: 'new', name: 'New', domain: 'new.example.test', type: 'static', root: '/srv/shop', https: 'none' });
  assert.notEqual(r.code, 0);
  assert.equal(sh('ls /etc/nginx/sites-available/behemoth-site-new.conf /etc/nginx/sites-enabled/behemoth-site-new.conf 2>&1').stdout.match(/No such file/g)?.length, 2, 'a NEW site that fails leaves nothing behind');
  sh('rm -f /etc/nginx/conf.d/zz-broken.conf /etc/nginx/conf.d/clash.conf && nginx -s reload');
  assert.match(get('shop.example.test'), /^200\n<h1>shop/, 'still served');

  // PHP (installs PHP-FPM).
  sh('mkdir -p /srv/php && echo "<?php echo \'php:\'.(1+2);" > /srv/php/index.php');
  r = job('apply', { slug: 'php', name: 'PHP', domain: 'php.example.test', type: 'php', root: '/srv/php', https: 'none' });
  assert.equal(r.code, 0, JSON.stringify(r.events));
  assert.match(get('php.example.test'), /^200\nphp:3/);
  assert.match(get('php.example.test', '/index.php'), /^200\nphp:3/);

  // Remove: gone, the others unaffected.
  r = job('remove', { slug: 'php' });
  assert.equal(r.code, 0, JSON.stringify(r.events));
  assert.match(sh('ls /etc/nginx/sites-available/ 2>&1').stdout, /^(?![\s\S]*behemoth-site-php)/, 'its file is gone');
  assert.match(get('api.example.test', '/', 'https'), /^200/);
  // The app's systemd unit needs systemd — refused cleanly here.
  r = job('apply', { slug: 'api', name: 'API', domain: 'api.example.test', type: 'proxy', port: 3999, root: '/srv/api', https: 'none', app: { command: '/usr/local/bin/node server.js', user: 'node' } });
  assert.match(r.error, /needs systemd/);
});
