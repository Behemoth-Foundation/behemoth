#!/usr/bin/env node
/**
 * =============================================================================
 * ops-helper/hosting.js — A site's web server, set up from FIELDS (Phase 16)
 * =============================================================================
 * The Add-site wizard's "Serve it" step. The browser never sends nginx
 * config — only fields (domain, folder, port, type…). This file turns them
 * into config from FIXED templates. Three parts:
 *
 *   clean(raw, opts)  → the checked spec, or throws 400 with a plain reason.
 *                       Used by Behemoth (preview, save) AND by the root
 *                       helper / runner (never trusting Behemoth's copy).
 *   render(spec)      → the nginx config text. Pure: same fields → same file.
 *                       (agent-go/hosting.go renders exactly the same text —
 *                       agent-go/parity_test.go checks it.)
 *   the RUNNER        `node hosting.js` as ROOT (the ops helper starts it in a
 *                     transient systemd unit; tests run it in a container),
 *                     the job in BHM_HOSTING: { op: 'apply' | 'remove', spec }.
 *                     Prints JSON lines like the other runners:
 *                     { t: 'log' | 'step' | 'result' | 'error' }.
 *
 * WHAT IT SETS UP (type):
 *   static   nginx serves the folder (optionally a single-page app: unknown
 *            paths → /index.html)
 *   proxy    nginx → http://127.0.0.1:<port>, plus OPTIONALLY the app itself
 *            as a systemd unit (behemoth-site-<slug>.service: a command, run
 *            as a NON-root user in the site's folder, its .env loaded) so
 *            Behemoth can restart it
 *   php      nginx + PHP-FPM (apt installs php-fpm if it's missing)
 * HTTPS (https):
 *   none          plain HTTP (e.g. behind a proxy that does TLS)
 *   letsencrypt   certbot --webroot (/var/www/certbot), renewed by certbot's
 *                 own timer; the person agreed to Let's Encrypt's terms
 *   cloudflare    a Cloudflare ORIGIN certificate the person pasted (the
 *                 helper writes it to /etc/behemoth/site-certs/<slug>.*,
 *                 root 600 — it never passes through the unit's environment)
 *
 * SAFE BY CONSTRUCTION:
 *   - only Behemoth's own files: /etc/nginx/sites-available/
 *     behemoth-site-<slug>.conf (+ its sites-enabled link) and
 *     /etc/systemd/system/behemoth-site-<slug>.service;
 *   - every value that lands in a file is checked against a strict pattern
 *     (no spaces, quotes, braces, semicolons, $ or % in paths / commands);
 *   - dot files (.env, .git…) are never served;
 *   - after writing: nginx -t, reload — and on ANY failure the previous file
 *     (or none) is put back and nginx reloaded, so a site can't break nginx
 *     for every other site.
 * Removing keeps certificates (Let's Encrypt's and pasted ones).
 * =============================================================================
 */

const fs = require('node:fs');
const path = require('node:path');
const { spawn } = require('node:child_process');

const SAFE_PATH = '/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin';
const NGINX_AVAILABLE = process.env.HOSTING_NGINX_AVAILABLE || '/etc/nginx/sites-available';
const NGINX_ENABLED = process.env.HOSTING_NGINX_ENABLED || '/etc/nginx/sites-enabled';
const UNIT_DIR = process.env.HOSTING_UNIT_DIR || '/etc/systemd/system';
const CERT_DIR = process.env.HOSTING_CERT_DIR || '/etc/behemoth/site-certs';
const ACME_ROOT = '/var/www/certbot';
const LOG_DIR = '/var/log/nginx';

const SLUG_RE = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;
const DOMAIN_RE = /^(?=.{4,253}$)([a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/;
// Paths that land in nginx / systemd files: no spaces, quotes, braces, ; $ % \.
const PATH_RE = /^\/[A-Za-z0-9._@+/-]*$/;
// One word of the app's command line (systemd's ExecStart, no shell).
const ARG_RE = /^[A-Za-z0-9@+=:,./_-]+$/;
const USER_RE = /^[a-z_][a-z0-9_-]{0,31}$/;
const EMAIL_RE = /^[^\s@"'<>;,]{1,64}@[a-z0-9.-]{1,190}\.[a-z]{2,63}$/i;
const TYPES = ['static', 'proxy', 'php'];
const HTTPS = ['none', 'letsencrypt', 'cloudflare'];
// Folders a site's web root may never be (the whole disk or a system area).
const BAD_ROOTS = new Set(['/', '/bin', '/boot', '/dev', '/etc', '/lib', '/lib64', '/proc', '/root', '/run', '/sbin', '/sys', '/usr', '/var', '/opt', '/home', '/tmp', '/srv', '/var/www', '/var/log', '/var/lib']);
const NEVER = ['/etc', '/proc', '/sys', '/dev', '/boot', '/root', '/run', '/var/lib/behemoth', '/opt/behemoth', '/opt/behemoth-ops', '/opt/behemoth-files', '/opt/behemoth-agent'];

const fail = (message) => Object.assign(new Error(message), { status: 400 });
const inside = (p, dir) => p === dir || p.startsWith(`${dir.replace(/\/$/, '')}/`);

/** A path that may land in a config file: absolute, clean, no odd characters. */
function cleanPathField(p, label) {
  const s = String(p || '').trim();
  if (!PATH_RE.test(s) || s.split('/').includes('..') || s.length > 300) throw fail(`${label}: an absolute path of letters, digits and . _ - @ + / only.`);
  const n = path.posix.normalize(s).replace(/\/$/, '') || '/';
  if (BAD_ROOTS.has(n)) throw fail(`${label}: ${n} is a system folder — use the site's own folder.`);
  if (NEVER.some((x) => inside(n, x))) throw fail(`${label}: ${n} can't be served.`);
  return n;
}

/**
 * Fields → the checked spec. Pure (no disk access) unless opts.fs: then the
 * folders / the app's program and user must exist (the helper + runner).
 *
 * raw = { slug, name, domain, www, type, root, webRoot, spa, port, maxBodyMB,
 *         https, email, agree, app: { command, user, envFile } }
 */
function clean(raw, { fsCheck = false, userInfo = null } = {}) {
  const r = raw || {};
  const slug = String(r.slug || '');
  if (!SLUG_RE.test(slug)) throw fail('Bad site slug.');
  const domain = String(r.domain || '')
    .trim()
    .toLowerCase();
  if (!DOMAIN_RE.test(domain)) throw fail('Hosting needs the site\'s domain (e.g. shop.example.com) — set it in Basics.');
  const type = TYPES.includes(r.type) ? r.type : null;
  if (!type) throw fail('Hosting: pick static, an app on a port, or PHP.');
  const https = HTTPS.includes(r.https) ? r.https : 'letsencrypt';
  const spec = {
    slug,
    name: String(r.name || slug).replace(/[^\w .,()&'-]/g, '').slice(0, 80),
    domain,
    // www.<domain> too (not for a www. domain itself or a deeper subdomain choice the person made).
    www: r.www === true && !domain.startsWith('www.'),
    type,
    https,
    maxBodyMB: Math.min(Math.max(Math.round(Number(r.maxBodyMB) || 50), 1), 1024),
  };
  if (type === 'static' || type === 'php') {
    const root = cleanPathField(r.root, 'Site folder');
    const sub = String(r.webRoot || '').replace(/^\/+|\/+$/g, '');
    if (sub && (!/^[A-Za-z0-9._@+/-]+$/.test(sub) || sub.split('/').includes('..'))) throw fail('Web folder: a folder inside the site\'s folder (e.g. public or dist).');
    spec.docroot = cleanPathField(sub ? `${root}/${sub}` : root, 'Web folder');
    if (type === 'static') spec.spa = r.spa === true;
  }
  if (type === 'proxy') {
    const port = Number(r.port); // a whole number — 3000.5 isn't a port
    if (!Number.isInteger(port) || port < 1024 || port > 65535) throw fail('App port: 1024 to 65535 (the port your app listens on, on 127.0.0.1).');
    spec.port = port;
    if (r.app && String(r.app.command || '').trim()) {
      const argv = String(r.app.command).trim().split(/\s+/);
      if (argv.length > 30 || !argv.every((a) => ARG_RE.test(a) && a.length <= 200)) throw fail('App command: plain words only — no quotes, $, %, ;, | or other shell characters (it runs without a shell).');
      if (!argv[0].startsWith('/')) throw fail('App command: start with the program\'s full path (e.g. /usr/bin/node server.js).');
      const user = String(r.app.user || '');
      if (!USER_RE.test(user) || user === 'root') throw fail('App user: the Linux user that runs the app — never root.');
      const root = cleanPathField(r.root, 'Site folder');
      let envFile = '';
      if (r.app.envFile) {
        envFile = cleanPathField(r.app.envFile, '.env file');
        if (!inside(envFile, root)) throw fail(".env file: must be inside the site's folder.");
      }
      spec.app = { argv, user, cwd: root, envFile };
    }
  }
  if (https === 'letsencrypt') {
    const email = String(r.email || '').trim();
    if (!EMAIL_RE.test(email)) throw fail("Let's Encrypt: an email address for expiry notices.");
    if (r.agree !== true) throw fail("Let's Encrypt: agree to its Subscriber Agreement first (letsencrypt.org/repository).");
    spec.email = email;
  }
  if (fsCheck) checkOnDisk(spec, userInfo);
  return spec;
}

/** The helper / runner: folders, program and user must really be there. */
function checkOnDisk(spec, userInfo) {
  const realDir = (p, label) => {
    let real;
    try {
      real = fs.realpathSync(p);
    } catch {
      throw fail(`${label}: ${p} doesn't exist.`);
    }
    if (!fs.statSync(real).isDirectory()) throw fail(`${label}: ${real} is not a folder.`);
    cleanPathField(real, label); // a link can't lead somewhere it shouldn't
    return real;
  };
  if (spec.docroot) spec.docroot = realDir(spec.docroot, 'Web folder');
  if (spec.app) {
    spec.app.cwd = realDir(spec.app.cwd, 'Site folder');
    let prog;
    try {
      prog = fs.realpathSync(spec.app.argv[0]);
    } catch {
      throw fail(`App command: ${spec.app.argv[0]} doesn't exist.`);
    }
    const st = fs.statSync(prog);
    if (!st.isFile() || !(st.mode & 0o111)) throw fail(`App command: ${prog} isn't an executable program.`);
    if (st.mode & 0o002) throw fail(`App command: ${prog} is writable by everyone.`);
    if (userInfo) {
      const u = userInfo(spec.app.user);
      if (!u) throw fail(`App user: there's no user "${spec.app.user}" on this server.`);
      if (u.uid === 0) throw fail('App user: never root.');
    }
    if (spec.app.envFile && fs.existsSync(spec.app.envFile) && !fs.statSync(spec.app.envFile).isFile()) throw fail('.env file: not a regular file.');
  }
}

// -----------------------------------------------------------------------------
// Rendering (keep agent-go/hosting.go identical — the parity test checks it)
// -----------------------------------------------------------------------------
const confName = (slug) => `behemoth-site-${slug}.conf`;
const unitName = (slug) => `behemoth-site-${slug}.service`;
const names = (spec) => [spec.domain, ...(spec.www ? [`www.${spec.domain}`] : [])].join(' ');

/** Where the certificate lives for an HTTPS mode. */
function certPaths(spec) {
  if (spec.https === 'letsencrypt') return { cert: `/etc/letsencrypt/live/behemoth-site-${spec.slug}/fullchain.pem`, key: `/etc/letsencrypt/live/behemoth-site-${spec.slug}/privkey.pem` };
  if (spec.https === 'cloudflare') return { cert: `${CERT_DIR}/${spec.slug}.crt`, key: `${CERT_DIR}/${spec.slug}.key` };
  return null;
}

/** The site itself (inside a server block), by type. */
function body(spec, { phpSocket = '/run/php/php-fpm.sock' } = {}) {
  const hide = ['    # Never serve dot files (.env, .git …) — except Let\'s Encrypt\'s. 404: not even "it exists".', '    location ~ /\\.(?!well-known/) {', '        return 404;', '    }'];
  if (spec.type === 'static') {
    return [
      `    root ${spec.docroot};`,
      '    index index.html index.htm;',
      '    location / {',
      `        try_files $uri $uri/ ${spec.spa ? '/index.html' : '=404'};`,
      '    }',
      ...hide,
    ];
  }
  if (spec.type === 'php') {
    return [
      `    root ${spec.docroot};`,
      '    index index.php index.html;',
      `    client_max_body_size ${spec.maxBodyMB}m;`,
      '    location / {',
      '        try_files $uri $uri/ /index.php?$query_string;',
      '    }',
      '    location ~ \\.php$ {',
      '        try_files $uri =404;',
      '        fastcgi_split_path_info ^(.+\\.php)(/.+)$;',
      '        include fastcgi_params;',
      '        fastcgi_param SCRIPT_FILENAME $realpath_root$fastcgi_script_name;',
      '        fastcgi_param DOCUMENT_ROOT $realpath_root;',
      `        fastcgi_pass unix:${phpSocket};`,
      '    }',
      ...hide,
    ];
  }
  const conn = `$behemoth_site_${spec.slug.replace(/-/g, '_')}_connection`;
  return [
    `    client_max_body_size ${spec.maxBodyMB}m;`,
    '    location / {',
    `        proxy_pass http://127.0.0.1:${spec.port};`,
    '        proxy_http_version 1.1;',
    '        proxy_set_header Host $host;',
    '        proxy_set_header X-Real-IP $remote_addr;',
    '        proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;',
    '        proxy_set_header X-Forwarded-Proto $scheme;',
    '        proxy_set_header Upgrade $http_upgrade;',
    `        proxy_set_header Connection ${conn};`,
    '        proxy_read_timeout 300s;',
    '    }',
  ];
}

/**
 * The nginx file. `stage`: 'final' (default) or 'acme' — plain HTTP serving
 * the site + the ACME folder, used once while Let's Encrypt checks the domain.
 */
function render(spec, { stage = 'final', phpSocket } = {}) {
  const tls = stage === 'final' ? certPaths(spec) : null;
  const logs = [`    access_log ${LOG_DIR}/behemoth-site-${spec.slug}.access.log;`, `    error_log ${LOG_DIR}/behemoth-site-${spec.slug}.error.log;`];
  const acme = ['    location ^~ /.well-known/acme-challenge/ {', `        root ${ACME_ROOT};`, '        default_type "text/plain";', '    }'];
  const site = body(spec, { phpSocket });
  const out = [
    `# Behemoth site "${spec.name}" (${spec.slug}) — GENERATED by Behemoth from the site's fields.`,
    '# Do not edit: Behemoth rewrites this file (Sites → the site → Hosting).',
    `# type=${spec.type} https=${spec.https} domain=${spec.domain}${spec.www ? ' +www' : ''}`,
    '',
  ];
  if (spec.type === 'proxy') {
    const conn = `$behemoth_site_${spec.slug.replace(/-/g, '_')}_connection`;
    out.push(`map $http_upgrade ${conn} {`, '    default upgrade;', "    ''      close;", '}', '');
  }
  out.push('server {', '    listen 80;', '    listen [::]:80;', `    server_name ${names(spec)};`, ...logs, ...acme);
  if (tls) out.push('    location / {', '        return 301 https://$host$request_uri;', '    }');
  else out.push(...site);
  out.push('}');
  if (tls) {
    out.push(
      '',
      'server {',
      '    listen 443 ssl http2;',
      '    listen [::]:443 ssl http2;',
      `    server_name ${names(spec)};`,
      `    ssl_certificate ${tls.cert};`,
      `    ssl_certificate_key ${tls.key};`,
      '    ssl_protocols TLSv1.2 TLSv1.3;',
      '    add_header Strict-Transport-Security "max-age=31536000" always;',
      ...logs,
      ...site,
      '}',
    );
  }
  return `${out.join('\n')}\n`;
}

/** The app's systemd unit (proxy sites that asked for one). */
function renderUnit(spec) {
  const a = spec.app;
  return `${[
    `# Behemoth site "${spec.name}" (${spec.slug}) — its app. GENERATED by Behemoth; do not edit.`,
    '[Unit]',
    `Description=${spec.name} (Behemoth site ${spec.slug})`,
    'After=network-online.target',
    'Wants=network-online.target',
    '',
    '[Service]',
    'Type=simple',
    `User=${a.user}`,
    `WorkingDirectory=${a.cwd}`,
    ...(a.envFile ? [`EnvironmentFile=-${a.envFile}`] : []),
    `Environment=PORT=${spec.port}`,
    `ExecStart=${a.argv.join(' ')}`,
    'Restart=on-failure',
    'RestartSec=3',
    'NoNewPrivileges=yes',
    'PrivateTmp=yes',
    'ProtectSystem=full',
    '',
    '[Install]',
    'WantedBy=multi-user.target',
  ].join('\n')}\n`;
}

// -----------------------------------------------------------------------------
// The runner (as root)
// -----------------------------------------------------------------------------
const out = (o) => process.stdout.write(`${JSON.stringify({ ...o, at: Date.now() })}\n`);
const say = (msg) => out({ t: 'log', msg });

function sh(cmd, args, { timeout = 5 * 60_000, env = {} } = {}) {
  return new Promise((resolve) => {
    const p = spawn(cmd, args, { env: { PATH: SAFE_PATH, LANG: 'C', DEBIAN_FRONTEND: 'noninteractive', ...env }, stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    const t = setTimeout(() => p.kill('SIGKILL'), timeout);
    p.stdout.on('data', (d) => (stdout += d));
    p.stderr.on('data', (d) => (stderr += d));
    p.on('error', (err) => (clearTimeout(t), resolve({ ok: false, code: -1, stdout, stderr: err.message })));
    p.on('close', (code) => (clearTimeout(t), resolve({ ok: code === 0, code, stdout, stderr })));
  });
}

const hasSystemd = () => fs.existsSync('/run/systemd/system');

async function reloadNginx() {
  // systemd on a real server; `nginx -s reload` where there's none (tests).
  const r = hasSystemd() ? await sh('systemctl', ['reload-or-restart', 'nginx']) : await sh('nginx', ['-s', 'reload']);
  if (!r.ok) throw new Error(`reloading nginx failed: ${(r.stderr || r.stdout).trim().slice(-300)}`);
}

async function testNginx() {
  const r = await sh('nginx', ['-t', '-q']);
  return r.ok ? null : (r.stderr || r.stdout).trim().split('\n').slice(-4).join(' ');
}

/**
 * Write the site's file, test, reload — or put the previous one back.
 * → previous text (null = there was none)
 */
async function install(text, slug) {
  const file = path.join(NGINX_AVAILABLE, confName(slug));
  const link = path.join(NGINX_ENABLED, confName(slug));
  const prev = fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : null;
  const hadLink = fs.existsSync(link);
  fs.writeFileSync(`${file}.tmp`, text, { mode: 0o644 });
  fs.renameSync(`${file}.tmp`, file);
  if (!hadLink) fs.symlinkSync(file, link);
  const bad = await testNginx();
  if (bad) {
    if (prev != null) fs.writeFileSync(file, prev, { mode: 0o644 });
    else {
      fs.rmSync(link, { force: true });
      fs.rmSync(file, { force: true });
    }
    throw new Error(`nginx refused the new config (the previous one is back): ${bad}`);
  }
  await reloadNginx();
  return prev;
}

/** PHP-FPM: installed (apt) if missing → its socket. */
async function phpSocket() {
  const find = () => {
    try {
      return fs
        .readdirSync('/run/php')
        .filter((f) => /^php[\d.]*-fpm\.sock$/.test(f))
        .sort()
        .pop();
    } catch {
      return null;
    }
  };
  let sock = find();
  if (!sock) {
    const have = await sh('sh', ['-c', 'ls /usr/sbin/php-fpm* 2>/dev/null']);
    if (!have.stdout.trim()) {
      say('Installing PHP-FPM (apt)…');
      await sh('apt-get', ['update', '-qq'], { timeout: 10 * 60_000 });
      const i = await sh('apt-get', ['install', '-y', '-qq', 'php-fpm'], { timeout: 15 * 60_000 });
      if (!i.ok) throw new Error(`installing php-fpm failed: ${i.stderr.trim().slice(-300)}`);
    }
    const bin = (await sh('sh', ['-c', 'ls /usr/sbin/php-fpm* 2>/dev/null | sort | tail -n1'])).stdout.trim();
    const svc = path.basename(bin); // php8.3-fpm
    if (hasSystemd()) await sh('systemctl', ['enable', '--now', svc]);
    else if (bin) await sh(bin, ['-D']); // tests: no systemd → start it directly
    for (let i = 0; i < 20 && !sock; i += 1) {
      await new Promise((r) => setTimeout(r, 500));
      sock = find();
    }
  }
  if (!sock) throw new Error('PHP-FPM is installed but its socket (/run/php/php*-fpm.sock) is missing.');
  return `/run/php/${sock}`;
}

async function apply(spec) {
  out({ t: 'step', step: 'check' });
  checkOnDisk(spec, (name) => {
    try {
      const pw = require('node:child_process').execFileSync('getent', ['passwd', name], { encoding: 'utf8', env: { PATH: SAFE_PATH } }).split(':');
      return { uid: Number(pw[2]) };
    } catch {
      return null;
    }
  });
  if (!(await sh('nginx', ['-v'])).ok) throw new Error('nginx is not installed on this server.');
  fs.mkdirSync(ACME_ROOT, { recursive: true, mode: 0o755 });
  let php;
  if (spec.type === 'php') {
    out({ t: 'step', step: 'php' });
    php = await phpSocket();
    say(`PHP-FPM: ${php}`);
  }
  if (spec.app) {
    out({ t: 'step', step: 'app' });
    if (!hasSystemd()) throw new Error("The app's own service needs systemd.");
    const unit = unitName(spec.slug);
    fs.writeFileSync(path.join(UNIT_DIR, unit), renderUnit(spec), { mode: 0o644 });
    await sh('systemctl', ['daemon-reload']);
    const r = await sh('systemctl', ['enable', '--now', unit]);
    if (!r.ok) throw new Error(`starting ${unit} failed: ${r.stderr.trim().slice(-300)}`);
    await sh('systemctl', ['restart', unit]);
    say(`${unit} is running (as ${spec.app.user})`);
  }
  let certificate = null;
  if (spec.https === 'letsencrypt') {
    out({ t: 'step', step: 'certificate' });
    const live = certPaths(spec).cert;
    if (!fs.existsSync(live)) {
      // Plain HTTP first, so Let's Encrypt can reach /.well-known/ on the domain.
      await install(render(spec, { stage: 'acme', phpSocket: php }), spec.slug);
      say(`Asking Let's Encrypt for ${names(spec).replace(' ', ' + ')}…`);
      const doms = names(spec)
        .split(' ')
        .flatMap((d) => ['-d', d]);
      const r = await sh('certbot', ['certonly', '--webroot', '-w', ACME_ROOT, '--cert-name', `behemoth-site-${spec.slug}`, ...doms, '--email', spec.email, '--agree-tos', '--no-eff-email', '--non-interactive', '--keep-until-expiring'], { timeout: 5 * 60_000 });
      if (!r.ok) throw new Error(`Let's Encrypt refused: ${(r.stderr || r.stdout).trim().split('\n').slice(-3).join(' ')} — does ${spec.domain} point at this server, and is port 80 open?`);
    } else say("Let's Encrypt certificate already there — certbot's timer renews it.");
    certificate = { mode: 'letsencrypt', file: live };
  }
  if (spec.https === 'cloudflare') {
    const c = certPaths(spec);
    if (!fs.existsSync(c.cert) || !fs.existsSync(c.key)) throw new Error('The Cloudflare origin certificate is missing — paste it again.');
    certificate = { mode: 'cloudflare', file: c.cert };
  }
  if (certificate) {
    const end = await sh('openssl', ['x509', '-enddate', '-noout', '-in', certificate.file]);
    const m = /notAfter=(.+)/.exec(end.stdout);
    if (m) certificate.expires = new Date(m[1]).toISOString();
  }
  out({ t: 'step', step: 'nginx' });
  await install(render(spec, { phpSocket: php }), spec.slug);
  const url = `${spec.https === 'none' ? 'http' : 'https'}://${spec.domain}/`;
  say(`nginx serves ${url}`);
  out({ t: 'result', ok: true, op: 'apply', conf: path.join(NGINX_AVAILABLE, confName(spec.slug)), url, certificate, unit: spec.app ? unitName(spec.slug) : null, accessLog: `${LOG_DIR}/behemoth-site-${spec.slug}.access.log` });
}

async function remove(spec) {
  out({ t: 'step', step: 'nginx' });
  const file = path.join(NGINX_AVAILABLE, confName(spec.slug));
  const link = path.join(NGINX_ENABLED, confName(spec.slug));
  const prev = fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : null;
  fs.rmSync(link, { force: true });
  fs.rmSync(file, { force: true });
  const bad = await testNginx();
  if (bad) {
    if (prev != null) {
      fs.writeFileSync(file, prev, { mode: 0o644 });
      fs.symlinkSync(file, link);
    }
    throw new Error(`nginx is unhappy without it (put back): ${bad}`);
  }
  await reloadNginx();
  const unit = unitName(spec.slug);
  if (fs.existsSync(path.join(UNIT_DIR, unit))) {
    out({ t: 'step', step: 'app' });
    await sh('systemctl', ['disable', '--now', unit]);
    fs.rmSync(path.join(UNIT_DIR, unit), { force: true });
    await sh('systemctl', ['daemon-reload']);
    say(`${unit} stopped and removed`);
  }
  say('Certificates are kept (certbot / /etc/behemoth/site-certs).');
  out({ t: 'result', ok: true, op: 'remove', conf: file });
}

async function main() {
  let job;
  try {
    job = JSON.parse(process.env.BHM_HOSTING || '');
  } catch {
    out({ t: 'error', msg: 'No hosting job (BHM_HOSTING).' });
    process.exit(2);
  }
  if (process.getuid?.() !== 0) {
    out({ t: 'error', msg: 'The hosting runner needs root (the ops helper runs it).' });
    process.exit(2);
  }
  try {
    // Re-check everything: the runner never trusts its caller's copy.
    const spec = job.op === 'remove' ? { slug: SLUG_RE.test(String(job.spec?.slug)) ? job.spec.slug : null } : clean(job.spec);
    if (!spec.slug) throw fail('Bad site slug.');
    if (job.op === 'remove') await remove(spec);
    else await apply(spec);
  } catch (err) {
    out({ t: 'error', msg: err.message });
    process.exit(1);
  }
}

if (require.main === module) main();

module.exports = { clean, render, renderUnit, certPaths, confName, unitName, SLUG_RE, DOMAIN_RE, CERT_DIR };
