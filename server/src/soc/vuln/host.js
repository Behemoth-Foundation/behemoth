/**
 * =============================================================================
 * soc/vuln/host.js — Server set-up checks (no CVE database needed)
 * =============================================================================
 *   ports()   what listens on a public interface (`ss -H -tuln`) compared
 *             with the firewall (UFW, read-only — services/security.js):
 *               open to anyone + not expected      → medium
 *               open to anyone + a database port    → critical
 *               listening on all interfaces but the firewall blocks it → low
 *                 (one firewall mistake from exposed: bind it to 127.0.0.1)
 *             "Expected" = 22/80/443, every UFW rule deploy.sh made (comment
 *             starts "Behemoth") and VULN_SCAN_EXPECTED_PORTS.
 *   config()  SSH server settings (sshd_config + sshd_config.d — first value
 *             wins, like sshd), nginx (server_tokens, old TLS, autoindex),
 *             .env file permissions (Behemoth's own), automatic security
 *             updates (unattended-upgrades).
 *   node()    is this Node.js missing a security release of its own line?
 *             (https://nodejs.org/dist/index.json marks releases that fix
 *             vulnerabilities with "security": true)
 *
 * Root-only files are read through the root file helper (services/files.js,
 * read-only here). Each check returns { ok, note, findings } and says
 * "unavailable" instead of failing on a Mac (local development).
 * =============================================================================
 */

const fs = require('node:fs');
const path = require('node:path');
const { execFile } = require('node:child_process');
const config = require('../../config/env');
const security = require('../../services/security');
const files = require('../../services/files');

const isLinux = process.platform === 'linux';
const USER = 'vuln-scan';

// Ports that must never be open to the internet (databases, caches, admin UIs).
const DANGEROUS = { 27017: 'MongoDB', 6379: 'Redis', 3306: 'MySQL', 5432: 'PostgreSQL', 9200: 'Elasticsearch', 11211: 'Memcached', 2375: 'Docker API', 5984: 'CouchDB', 5055: 'Behemoth (must sit behind nginx)' };

function run(cmd, args) {
  return new Promise((resolve) => {
    execFile(cmd, args, { timeout: 30_000, maxBuffer: 8 * 1024 * 1024, env: { PATH: process.env.PATH, LANG: 'C' } }, (err, stdout, stderr) => resolve({ ok: !err, stdout: String(stdout || ''), stderr: String(stderr || err?.message || '') }));
  });
}

const finding = (category, key, severity, title, fix, details = '') => ({ key: `${category}|${key}`, category, severity, title, fix, details });

// -----------------------------------------------------------------------------
// Ports
// -----------------------------------------------------------------------------
/** "22/tcp", "10000:20000/udp", "443" → { from, to, proto } (null = not a port rule, e.g. "OpenSSH"). */
function parseUfwTo(to) {
  const m = String(to)
    .replace(/\s*\(v6\)$/, '')
    .match(/^(\d+)(?::(\d+))?(?:\/(tcp|udp))?$/);
  if (m) return { from: Number(m[1]), to: Number(m[2] || m[1]), proto: m[3] || 'any' };
  if (/^OpenSSH/.test(to)) return { from: 22, to: 22, proto: 'tcp' };
  if (/^Nginx Full/.test(to)) return { from: 80, to: 443, proto: 'tcp', list: [80, 443] };
  return null;
}

/** "22/tcp,5070/udp,10000-20000/udp" → [{ from, to, proto }] */
function parseExpected(list) {
  return list
    .map((s) => s.trim().match(/^(\d+)(?:[-:](\d+))?(?:\/(tcp|udp))?$/))
    .filter(Boolean)
    .map((m) => ({ from: Number(m[1]), to: Number(m[2] || m[1]), proto: m[3] || 'any' }));
}

const covers = (r, port, proto) => (r.proto === 'any' || r.proto === proto) && (r.list ? r.list.includes(port) : port >= r.from && port <= r.to);

async function ports() {
  if (!isLinux) return { ok: false, unavailable: true, note: 'Port check runs on a Linux server only (`ss`).', findings: [] };
  const r = await run('ss', ['-H', '-tuln']);
  if (!r.ok) return { ok: false, note: `ss failed: ${r.stderr.trim().slice(0, 200)}`, findings: [] };

  // Public listeners: 0.0.0.0, [::], * (all interfaces) or a public address.
  const listening = new Map(); // "22/tcp" → { port, proto, addrs: Set }
  for (const line of r.stdout.split('\n')) {
    const cols = line.trim().split(/\s+/);
    if (cols.length < 5) continue;
    const proto = cols[0] === 'tcp' ? 'tcp' : cols[0] === 'udp' ? 'udp' : null;
    if (!proto || (proto === 'tcp' && cols[1] !== 'LISTEN')) continue;
    const local = cols[4];
    const i = local.lastIndexOf(':');
    const addr = local.slice(0, i).replace(/^\[|\]$/g, '').replace(/%.*$/, '');
    const port = Number(local.slice(i + 1));
    if (!port || /^(127\.|::1$|localhost)/.test(addr) || addr.startsWith('::ffff:127.')) continue; // loopback only = fine
    const k = `${port}/${proto}`;
    const e = listening.get(k) || { port, proto, addrs: new Set() };
    e.addrs.add(addr || '*');
    listening.set(k, e);
  }

  const fw = await security.firewall();
  const ufwOn = fw.available && fw.status === 'active';
  const allows = fw.available
    ? fw.rules
        .filter((x) => /^ALLOW/.test(x.action))
        .map((x) => ({ ...parseUfwTo(x.to), anywhere: /^Anywhere/.test(x.from), comment: x.comment || '' }))
        .filter((x) => x.from != null)
    : [];
  const expected = [
    { from: 22, to: 22, proto: 'tcp' },
    { from: 80, to: 80, proto: 'tcp' },
    { from: 443, to: 443, proto: 'tcp' },
    ...allows.filter((a) => /^Behemoth/i.test(a.comment)),
    ...parseExpected(config.vuln.expectedPorts),
  ];

  const findings = [];
  if (fw.available && !ufwOn) findings.push(finding('ports', 'ufw-off', 'critical', 'The server firewall (UFW) is OFF — every listening port is open to the internet', 'Turn it back on: redeploy (deploy.sh sets the rules up) or sudo ufw enable.'));

  for (const l of listening.values()) {
    const name = DANGEROUS[l.port] ? ` (${DANGEROUS[l.port]})` : '';
    const rule = allows.find((a) => covers(a, l.port, l.proto));
    const openToAll = !fw.available ? null : !ufwOn || (rule && rule.anywhere);
    const isExpected = expected.some((e) => covers(e, l.port, l.proto));
    const where = [...l.addrs].join(', ');
    if (openToAll === null) {
      if (DANGEROUS[l.port]) findings.push(finding('ports', `${l.port}/${l.proto}`, 'medium', `Port ${l.port}/${l.proto}${name} listens on ${where} — firewall state unknown`, `Bind it to 127.0.0.1, and check the firewall (${fw.reason || 'UFW unreadable'}).`));
      continue;
    }
    if (openToAll && DANGEROUS[l.port]) {
      findings.push(finding('ports', `${l.port}/${l.proto}`, 'critical', `Port ${l.port}/${l.proto}${name} is open to the whole internet`, `Bind the service to 127.0.0.1 and remove any UFW allow rule for ${l.port}.`));
    } else if (openToAll && !isExpected) {
      findings.push(finding('ports', `${l.port}/${l.proto}`, 'medium', `Port ${l.port}/${l.proto} is open to the internet and isn't on the expected list`, `If it's meant to be open, add it to VULN_SCAN_EXPECTED_PORTS (console .env) — otherwise close it (sudo ufw delete allow ${l.port}/${l.proto}) or stop the service.`));
    } else if (!openToAll && !rule && (DANGEROUS[l.port] || !isExpected)) {
      findings.push(finding('ports', `${l.port}/${l.proto}:bound`, 'low', `Port ${l.port}/${l.proto}${name} listens on all interfaces (${where}) — only the firewall keeps it private`, 'Bind it to 127.0.0.1 in its own settings so one firewall mistake can\'t expose it.'));
    }
  }
  return { ok: true, note: `${listening.size} public listener(s)${fw.available ? `, firewall ${fw.status}` : ` (firewall unreadable: ${fw.reason})`}`, findings };
}

// -----------------------------------------------------------------------------
// Configuration
// -----------------------------------------------------------------------------
async function readText(p) {
  try {
    return (await files.readText(p, USER)).text;
  } catch {
    return null;
  }
}
async function listDir(dir, filter) {
  try {
    const r = await files.list(dir, USER);
    return r.entries.filter((e) => e.type === 'file' && filter(e.name)).map((e) => e.path).sort();
  } catch {
    return [];
  }
}

/** sshd: "first obtained value wins". Ubuntu includes sshd_config.d/*.conf at the top of sshd_config. */
async function sshSettings() {
  const main = await readText('/etc/ssh/sshd_config');
  if (main == null) return null;
  const parts = [...(await Promise.all((await listDir('/etc/ssh/sshd_config.d', (n) => n.endsWith('.conf'))).map(readText))), main];
  const s = {};
  for (const text of parts) {
    if (!text) continue;
    for (const raw of text.split('\n')) {
      const line = raw.replace(/#.*/, '').trim();
      if (!line) continue;
      if (/^match\s/i.test(line)) break; // Match blocks apply to some clients only — stop at the first
      const [k, ...v] = line.split(/\s+/);
      const key = k.toLowerCase();
      if (!(key in s)) s[key] = v.join(' ').toLowerCase();
    }
  }
  return s;
}

async function sshChecks(out) {
  const s = await sshSettings();
  if (!s) return 'SSH config unreadable';
  // Defaults when not set (OpenSSH 9.x): PermitRootLogin prohibit-password,
  // PasswordAuthentication yes, X11Forwarding no, MaxAuthTries 6.
  const get = (k, def) => s[k] ?? def;
  if (get('permitemptypasswords', 'no') === 'yes') out.push(finding('config', 'ssh:empty-passwords', 'critical', 'SSH allows accounts with EMPTY passwords', 'Set PermitEmptyPasswords no in /etc/ssh/sshd_config.d/00-app-hardening.conf and restart ssh.'));
  if (get('permitrootlogin', 'prohibit-password') === 'yes') out.push(finding('config', 'ssh:root-password', 'high', 'SSH lets root sign in with a password', 'Set PermitRootLogin prohibit-password (keys only) or no.'));
  if (get('passwordauthentication', 'yes') === 'yes') out.push(finding('config', 'ssh:passwords', 'medium', 'SSH accepts passwords (not only keys)', 'Set PasswordAuthentication no once everyone signs in with a key — password guessing then can\'t work at all.'));
  if (get('kbdinteractiveauthentication', 'no') === 'yes' && get('passwordauthentication', 'yes') === 'no') out.push(finding('config', 'ssh:kbd', 'low', 'SSH keyboard-interactive sign-in is on (a second way to type a password)', 'Set KbdInteractiveAuthentication no.'));
  if (get('x11forwarding', 'no') === 'yes') out.push(finding('config', 'ssh:x11', 'low', 'SSH X11 forwarding is on (not needed on a server)', 'Set X11Forwarding no.'));
  if (Number(get('maxauthtries', '6')) > 4) out.push(finding('config', 'ssh:maxauthtries', 'low', `SSH allows ${get('maxauthtries', '6')} password/key tries per connection`, 'Set MaxAuthTries 3.'));
  return null;
}

async function nginxChecks(out) {
  const confs = [
    '/etc/nginx/nginx.conf',
    ...(await listDir('/etc/nginx/conf.d', (n) => n.endsWith('.conf'))),
    ...(await listDir('/etc/nginx/sites-enabled', () => true)),
  ];
  const texts = (await Promise.all(confs.map(async (p) => ({ p, text: await readText(p) })))).filter((x) => x.text != null);
  if (!texts.length) return 'nginx config unreadable';
  const all = texts.map((x) => x.text.replace(/#.*/g, '')).join('\n');
  if (!/server_tokens\s+off\s*;/.test(all)) out.push(finding('config', 'nginx:server_tokens', 'low', 'nginx tells everyone its exact version (server_tokens is on)', 'Add "server_tokens off;" to the http block of /etc/nginx/nginx.conf, then sudo nginx -t && sudo systemctl reload nginx.'));
  for (const { p, text } of texts) {
    const t = text.replace(/#.*/g, '');
    const protos = (t.match(/ssl_protocols\s+([^;]+);/) || [])[1];
    if (protos && /TLSv1(\.1)?\b(?!\.[23])/.test(protos)) out.push(finding('config', `nginx:tls:${p}`, 'medium', `${path.basename(p)} still allows TLS 1.0 / 1.1`, `Set ssl_protocols TLSv1.2 TLSv1.3; in ${p}.`));
    if (/autoindex\s+on\s*;/.test(t)) out.push(finding('config', `nginx:autoindex:${p}`, 'medium', `${path.basename(p)} lists folder contents (autoindex on)`, `Remove "autoindex on;" from ${p}.`));
  }
  return null;
}

function envPermChecks(out) {
  for (const [label, file] of [
    ['Behemoth .env', path.join(__dirname, '..', '..', '..', '.env')],
  ]) {
    let st;
    try {
      st = fs.statSync(file);
    } catch {
      continue;
    }
    if (st.mode & 0o077) {
      const sev = st.mode & 0o004 ? 'high' : 'medium';
      out.push(finding('config', `env-perms:${label}`, sev, `${label} can be read by ${st.mode & 0o004 ? 'every account on the server' : 'its group'} (mode ${(st.mode & 0o777).toString(8)})`, `chmod 600 ${file}`));
    }
  }
}

async function autoUpdateChecks(out) {
  if (!isLinux) return;
  const text = await readText('/etc/apt/apt.conf.d/20auto-upgrades');
  if (text == null || !/APT::Periodic::Unattended-Upgrade\s+"1"/.test(text)) {
    out.push(finding('config', 'unattended-upgrades', 'medium', 'Automatic security updates (unattended-upgrades) are off', 'sudo apt install unattended-upgrades && sudo dpkg-reconfigure -plow unattended-upgrades'));
  }
}

async function configChecks() {
  const findings = [];
  const skipped = [];
  envPermChecks(findings);
  if (isLinux) {
    const a = await sshChecks(findings);
    const b = await nginxChecks(findings);
    await autoUpdateChecks(findings);
    if (a) skipped.push(a);
    if (b) skipped.push(b);
  } else {
    skipped.push('SSH / nginx / auto-update checks run on a Linux server only');
  }
  return { ok: true, note: skipped.length ? `skipped: ${skipped.join('; ')}` : 'SSH, nginx, .env permissions, automatic updates', findings };
}

// -----------------------------------------------------------------------------
// Node.js itself
// -----------------------------------------------------------------------------
const cmpVer = (a, b) => {
  const x = a.replace(/^v/, '').split('.').map(Number);
  const y = b.replace(/^v/, '').split('.').map(Number);
  for (let i = 0; i < 3; i += 1) if (x[i] !== y[i]) return x[i] - y[i];
  return 0;
};

async function node() {
  let list;
  try {
    const res = await fetch(config.vuln.nodeIndexUrl, { signal: AbortSignal.timeout(20_000) });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    list = await res.json();
  } catch (err) {
    return { ok: false, note: `Couldn't read nodejs.org's release list (${err.message})`, findings: [] };
  }
  const mine = process.version;
  const major = mine.split('.')[0];
  const sameLine = list.filter((r) => r.version.split('.')[0] === major);
  const newerSec = sameLine.filter((r) => r.security && cmpVer(r.version, mine) > 0);
  const latest = sameLine.map((r) => r.version).sort(cmpVer).pop();
  const findings = [];
  if (newerSec.length) {
    findings.push({
      ...finding('node', `node:${mine}`, 'high', `Node.js ${mine} is missing ${newerSec.length} security release(s) (latest ${latest})`, `Install Node.js ${latest} on the server, then restart everything that runs on Node (Behemoth included).`),
      details: `Security releases since ${mine}: ${newerSec.map((r) => r.version).join(', ')}`,
      references: [{ type: 'ADVISORY', url: 'https://nodejs.org/en/blog/vulnerability' }],
    });
  }
  // Odd-numbered majors never become LTS (about 6 months of fixes) — a
  // server should run an even-numbered LTS line.
  if (Number(major.slice(1)) % 2 === 1) findings.push(finding('node', `node-odd:${major}`, 'low', `Node.js ${major} is an odd-numbered (short-support) line`, 'Use an even-numbered LTS line on servers.'));
  return { ok: true, note: `Node.js ${mine} (latest in its line: ${latest || '?'})`, findings };
}

module.exports = { ports, configChecks, node, parseUfwTo, parseExpected, sshSettings };
