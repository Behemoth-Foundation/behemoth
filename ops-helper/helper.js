#!/usr/bin/env node
/**
 * =============================================================================
 * ops-helper/helper.js — Behemoth's root ops helper (production server only)
 * =============================================================================
 * Why it exists: the Deploy center and Jobs apps need a few things only root
 * can do — run deploy.sh, install Ubuntu updates, reboot, run a scheduled
 * job now. Behemoth runs as its own unprivileged user, so this small service runs
 * as root and does EXACTLY these actions and nothing else: no shell, no
 * commands from the request — every command line is fixed here; requests
 * only pick an action, a commit id, a minute count or a job id that must
 * already exist on the server.
 *
 * THE LOCK — a second code that only root can check:
 *   Every action that changes something needs a 6-digit code from the
 *   "Behemoth server actions" entry in an authenticator app. Its secret is
 *   /etc/behemoth/ops-totp (root, 0600 — deploy.sh creates it and shows
 *   the QR code once in the SSH terminal). So even someone who took over the
 *   Behemoth's process (its unprivileged user) can't make this helper do anything:
 *   they can't read the secret. A used code can't be replayed, and 5 wrong
 *   codes in 15 minutes lock all actions for 15 minutes.
 *
 * Long jobs (deploy, apt) run as their own transient systemd units
 * (systemd-run), NOT as children of this helper: they survive Behemoth
 * restarting in the middle of a deploy, and their output is in the journal
 * (journalctl -u behemoth-deploy-…). /job reads that back.
 *
 * Locked down like the file helper: Unix socket only (/run/behemoth-ops/
 * ops.sock, 0660, the app user's group), code copied to root-owned
 * /opt/behemoth-ops on every deploy, systemd hardening
 * (deploy/systemd/behemoth-ops.service.template), every request in the journal.
 *
 * Note: deploy.sh itself (BEHEMOTH_ROOT/deploy.sh — it deploys BEHEMOTH, never
 * a managed site) comes from Behemoth's install folder — the same as when a
 * person runs it with sudo. The code gate makes sure only a person with the
 * authenticator can start it.
 *
 * Protocol: plain HTTP over the socket (server/src/services/ops.js).
 *   GET  /status                       { totpEnrolled, locked, reboot, deployScript }
 *   GET  /cron                         crontabs + systemd timers (+ last result)
 *   GET  /job?unit=&cursor=            one job's state + new log lines
 *   POST /deploy      { code, ref? }   deploy.sh [--ref <commit>]
 *   GET  /deploy-targets               the APPROVED site deploy configs
 *   POST /deploy-target/approve { code, target }   check the script + add /
 *                                      replace it in the root allow-list
 *   POST /deploy-target/remove  { code, id }        take it off the list
 *   POST /site-deploy { code, id }     run an APPROVED config (from the
 *                                      allow-list on disk — never the request)
 *   POST /self-update { code, version }  verify the downloaded release's
 *                                      minisign signature, unpack it root-owned,
 *                                      run ITS deploy.sh --from-dir
 *   POST /apt         { code, mode: 'security'|'all' }
 *   POST /reboot      { code, minutes } shutdown -r +minutes
 *   POST /reboot/cancel { code }       shutdown -c
 *   POST /run         { code, id }     run a timer's service / a cron line now
 *   POST /verify      { code }         only check a code (the Vault app unlock)
 *   GET  /backup/jobs                  the APPROVED backup jobs (no secrets)
 *   POST /backup/approve { code, job, fingerprint }  check + write it to the root
 *                                      allow-list (/etc/behemoth/backup-jobs.d)
 *   POST /backup/forget  { id }        take a job off the list (no code: it
 *                                      only takes power away)
 *   POST /backup/start   { id, op, fingerprint, restore?, code? }  run an
 *                                      APPROVED job (backup.js as root in a
 *                                      unit); a RESTORE needs a code
 *   POST /update      { code, plan }   the Updates app: update.js as root in a
 *                                      unit — Ubuntu (security | all), Node.js,
 *                                      npm audit fix per site (AS the folder's
 *                                      owner, never root), reboot. One at a time.
 *   POST /hosting/apply  { code, spec, cert? }  a site's web server from
 *                                      FIELDS (hosting.js: fixed templates,
 *                                      nginx -t, rollback) — as root in a unit;
 *                                      a pasted Cloudflare origin certificate
 *                                      is written HERE (root 600), never via
 *                                      the unit's environment
 *   POST /hosting/remove { code, slug } take its nginx file (+ app unit) away
 *   POST /docker/install { code }      Vessels: Docker Engine from Docker's
 *                                      apt repo (key fingerprint pinned) + the
 *                                      Docker helper (docker-install.sh, fixed —
 *                                      no input), in a unit
 *   GET  /tunnel                       the status-page tunnel: installed?
 *                                      running? which mode, its public URL
 *   POST /tunnel/start { code, mode: 'quick'|'named', token? }  cloudflared
 *                                      (pinned + SHA-256, installed if needed)
 *                                      as behemoth-tunnel.service → ONLY the
 *                                      fixed local listener 127.0.0.1:8099,
 *                                      which serves nothing but
 *                                      /var/www/behemoth-status (no fields)
 *   POST /tunnel/stop  { code }        stop it, forget the token
 *   POST /backup/install-tools { code } restic + rclone (pinned versions,
 *                                      checked against pinned SHA-256) and
 *                                      mongodump (apt)
 *   Header X-Behemoth-User: the signed-in Behemoth user (for the log line).
 *
 * SITE DEPLOYS — the allow-list (/etc/behemoth/deploy-targets.d/<id>.json,
 * root-only): Behemoth can only ASK to approve a config; the helper checks
 * the script and writes the entry only with a valid server code. A run uses
 * the entry on disk, so editing a config in Behemoth changes nothing until
 * it's approved again. Script rules (checked at approval AND at every run):
 *   - an executable regular file, not world-writable;
 *   - owned by root or by the user it runs as (nobody else can change it);
 *   - run as ROOT: the script and every folder above it root-owned and not
 *     writable by group / others.
 *
 * SELF-UPDATE: Behemoth (unprivileged) downloads behemoth-v<ver>.tar.gz +
 * .minisig into UPDATE_STAGING_DIR; the helper checks the signature against
 * /etc/behemoth/release-key.pub (root-owned, fixed at install) and that its
 * trusted comment is exactly "behemoth v<ver>", refuses older versions,
 * unpacks to /opt/behemoth/update-src/<ver> and runs THAT release's
 * deploy.sh --from-dir.
 *
 * Settings (environment, /etc/behemoth/ops-helper.env, written by deploy.sh):
 *   OPS_SOCKET, OPS_SOCKET_GROUP, BEHEMOTH_ROOT, OPS_TOTP_FILE,
 *   UPDATE_STAGING_DIR
 * =============================================================================
 */

const fs = require('node:fs');
const http = require('node:http');
const path = require('node:path');
const crypto = require('node:crypto');
const { execFile, execFileSync } = require('node:child_process');
const totp = require('./totp');
const minisign = require('./minisign');

const SOCKET = process.env.OPS_SOCKET || '/run/behemoth-ops/ops.sock';
const GROUP = process.env.OPS_SOCKET_GROUP || 'behemoth';
const BEHEMOTH_ROOT = process.env.BEHEMOTH_ROOT || '/opt/behemoth/current';
const TOTP_FILE = process.env.OPS_TOTP_FILE || '/etc/behemoth/ops-totp';
const DEPLOY_SCRIPT = path.join(BEHEMOTH_ROOT, 'deploy.sh');
const TARGETS_DIR = process.env.DEPLOY_TARGETS_DIR || '/etc/behemoth/deploy-targets.d';
const RELEASE_KEY = process.env.RELEASE_KEY_FILE || '/etc/behemoth/release-key.pub';
const STAGING = process.env.UPDATE_STAGING_DIR || '/var/lib/behemoth/data/updates';
const UPDATE_SRC = process.env.UPDATE_SRC_DIR || '/opt/behemoth/update-src';
const VERSION_RE = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.]+)?$/;

const log = (msg) => console.log(`${new Date().toISOString()} ${msg}`);

// -----------------------------------------------------------------------------
// Backups (the Backups app): the runner is ops-helper/backup.js
// -----------------------------------------------------------------------------
const BACKUP_JS = path.join(__dirname, 'backup.js');
const BACKUP_JOBS_DIR = process.env.BACKUP_JOBS_DIR || '/etc/behemoth/backup-jobs.d';
const BACKUP_BIN_DIR = '/usr/local/lib/behemoth/bin';
const BACKUP_WORK = '/var/lib/behemoth-backup';
/**
 * The tools, PINNED: exact versions and the SHA-256 their projects publish
 * (restic: SHA256SUMS of the GitHub release; rclone: downloads.rclone.org
 * SHA256SUMS). rclone 1.75.2 rather than the newest: releases get two weeks
 * before Behemoth trusts them. Updating = change all four lines together.
 */
const BACKUP_TOOLS = {
  restic: {
    version: '0.19.1',
    url: (a) => `https://github.com/restic/restic/releases/download/v0.19.1/restic_0.19.1_linux_${a}.bz2`,
    sha256: { amd64: 'f415415624dcc452f2a02b8c33641791a8c6d6d3b65bbb3543fcf9a25151585c', arm64: 'a5f64aaab53d51e311fa3829124c5b703f2d14cf187d8640b6be3b2b49376465' },
  },
  rclone: {
    version: '1.75.2',
    url: (a) => `https://downloads.rclone.org/v1.75.2/rclone-v1.75.2-linux-${a}.zip`,
    sha256: { amd64: '349ac8fba6ff65d6247043f1750cdcb518ec5d500ef91463a10d37c0ccdf3702', arm64: '7e1e8d69654941b7b7df84ee74c5f7fb09cce7d5496947fb7bf16b55ff427d10' },
  },
};

/**
 * SECURITY: an approved job's environment reaches restic / rclone running
 * as ROOT. Only these exact names are accepted — e.g. RESTIC_PASSWORD_COMMAND
 * or rclone's sftp "ssh" option would run any command as root.
 */
const BACKUP_ENV_OK = new Set([
  'AWS_ACCESS_KEY_ID', 'AWS_SECRET_ACCESS_KEY', 'AWS_DEFAULT_REGION',
  ...['TYPE', 'HOST', 'PORT', 'USER', 'PASS', 'KEY_PEM', 'SHELL_TYPE', 'URL', 'VENDOR', 'DOMAIN', 'TOKEN', 'DRIVE_ID', 'DRIVE_TYPE', 'EXPLICIT_TLS', 'TLS'].map((k) => `RCLONE_CONFIG_BHM_${k}`),
]);
const RCLONE_TYPES = new Set(['sftp', 'ftp', 'webdav', 'smb', 'drive', 'onedrive', 'dropbox']);
const BAD_SOURCE = ['/proc', '/sys', '/dev', '/run'];

/** Validate a job sent for approval → the spec the root runner will use. */
function cleanBackupJob(j) {
  const bad = (m) => {
    throw fail(400, `Backup job: ${m}`);
  };
  const id = String(j?.id || '');
  if (!/^[0-9a-f]{24}$/.test(id)) bad('bad id.');
  const repo = j.repo || {};
  const url = String(repo.url || '');
  if (!(url.startsWith('s3:https://') || url.startsWith('rclone:bhm:') || (url.startsWith('/') && !url.split('/').includes('..'))) || url.length > 2000 || /[\0\n]/.test(url)) bad('the destination must be S3 (https), rclone:bhm:… or an absolute folder.');
  const env = {};
  for (const [k, v] of Object.entries(repo.env || {})) {
    if (!BACKUP_ENV_OK.has(k)) bad(`${k} isn't allowed in a backup job's environment.`);
    const s = String(v);
    if (s.length > 20000 || s.includes('\0')) bad(`${k} is too long.`);
    env[k] = s;
  }
  if (url.startsWith('rclone:') && !RCLONE_TYPES.has(env.RCLONE_CONFIG_BHM_TYPE)) bad('unknown rclone destination type.');
  const obscure = (Array.isArray(repo.obscure) ? repo.obscure : []).filter((k) => BACKUP_ENV_OK.has(k));
  const password = String(repo.password || '');
  if (password.length < 16 || password.length > 200) bad('the repository key looks wrong.');
  const abs = (p) => {
    const s = String(p || '');
    if (!s.startsWith('/') || s.includes('\0') || s.split('/').includes('..') || s.length > 1000) bad(`${s || '(empty)'} isn't an absolute path.`);
    if (BAD_SOURCE.some((x) => s === x || s.startsWith(`${x}/`))) bad(`${s} is a system area.`);
    return s;
  };
  const src = j.sources || {};
  const paths = (src.paths || []).slice(0, 100).map(abs);
  const dumps = (src.dumps || []).slice(0, 50).map((d) => {
    if (!/^[\w.-]{1,80}$/.test(String(d.name || ''))) bad('a database dump has a bad name.');
    if (!/^mongodb(\+srv)?:\/\//.test(String(d.uri || '')) || String(d.uri).length > 2000 || /[\0\n]/.test(String(d.uri))) bad(`${d.name}: not a MongoDB connection string.`);
    return { name: d.name, uri: String(d.uri) };
  });
  const files = (src.files || []).slice(0, 50).map((f) => {
    if (!/^[\w.-]{1,80}$/.test(String(f.name || ''))) bad('a file has a bad name.');
    return { name: f.name, from: abs(f.from) };
  });
  const excludes = (j.excludes || []).slice(0, 200).map((e) => String(e).slice(0, 300)).filter((e) => !e.includes('\0'));
  const n = (v) => Math.max(0, Math.min(1000, Math.round(Number(v) || 0)));
  const r = j.retention || {};
  const binOf = (name) => [path.join(BACKUP_BIN_DIR, name), `/usr/bin/${name}`, `/usr/local/bin/${name}`].find((p) => fs.existsSync(p)) || path.join(BACKUP_BIN_DIR, name);
  return {
    id,
    name: String(j.name || '').slice(0, 60),
    host: String(j.host || 'behemoth').replace(/[^\w.-]/g, '').slice(0, 64) || 'behemoth',
    bins: { restic: binOf('restic'), rclone: binOf('rclone'), mongodump: binOf('mongodump'), mongorestore: binOf('mongorestore') },
    repo: { url, env, obscure, password },
    sources: { paths, dumps, files },
    excludes,
    retention: { hourly: n(r.hourly), daily: n(r.daily), weekly: n(r.weekly), monthly: n(r.monthly) },
    stagingRoot: path.join(BACKUP_WORK, 'staging'),
    restoreRoot: path.join(BACKUP_WORK, 'restores'),
  };
}

function backupJobs() {
  let names = [];
  try {
    names = fs.readdirSync(BACKUP_JOBS_DIR).filter((f) => /^[0-9a-f]{24}\.meta\.json$/.test(f));
  } catch {
    return [];
  }
  return names.map((f) => {
    try {
      return JSON.parse(fs.readFileSync(path.join(BACKUP_JOBS_DIR, f), 'utf8'));
    } catch {
      return null;
    }
  }).filter(Boolean);
}

// -----------------------------------------------------------------------------
// Updates (the Updates app): the runner is ops-helper/update.js
// -----------------------------------------------------------------------------
const UPDATE_JS = path.join(__dirname, 'update.js');

// -----------------------------------------------------------------------------
// Hosting (Phase 16): ops-helper/hosting.js checks + renders + runs
// -----------------------------------------------------------------------------
const hosting = require('./hosting');

// -----------------------------------------------------------------------------
// The status-page tunnel (Phase 17): cloudflared → the local listener ONLY
// -----------------------------------------------------------------------------
const { CLOUDFLARED, CLOUDFLARED_BIN, TUNNEL_UNIT, TUNNEL_ENV, STATUS_ROOT, LISTENER_PORT, LISTENER_CONF, LISTENER_TEXT, TOKEN_RE, tunnelUnit } = require('./tunnel');

async function installCloudflared() {
  const arch = { x64: 'amd64', arm64: 'arm64' }[process.arch];
  if (!arch) throw fail(400, `No cloudflared build for ${process.arch}.`);
  if (fs.existsSync(CLOUDFLARED_BIN)) {
    const v = await run(CLOUDFLARED_BIN, ['--version']);
    if (v.stdout.includes(CLOUDFLARED.version)) return CLOUDFLARED.version;
  }
  // Fetched outside this (network-less) helper, SHA-256 checked here — download().
  const data = await download(CLOUDFLARED.url(arch), CLOUDFLARED.sha256[arch], 'cloudflared');
  const tmp = `${CLOUDFLARED_BIN}.${process.pid}`;
  fs.writeFileSync(tmp, data, { mode: 0o755 });
  fs.renameSync(tmp, CLOUDFLARED_BIN);
  return CLOUDFLARED.version;
}

/** The local listener: fixed text, nginx -t, reload (rolled back if refused). */
async function ensureListener() {
  fs.mkdirSync(STATUS_ROOT, { recursive: true, mode: 0o755 });
  const link = '/etc/nginx/sites-enabled/behemoth-status-local.conf';
  const prev = fs.existsSync(LISTENER_CONF) ? fs.readFileSync(LISTENER_CONF, 'utf8') : null;
  if (prev === LISTENER_TEXT && fs.existsSync(link)) return;
  fs.writeFileSync(LISTENER_CONF, LISTENER_TEXT, { mode: 0o644 });
  if (!fs.existsSync(link)) fs.symlinkSync(LISTENER_CONF, link);
  const t = await run('nginx', ['-t', '-q']);
  if (!t.ok) {
    if (prev != null) fs.writeFileSync(LISTENER_CONF, prev);
    else {
      fs.rmSync(link, { force: true });
      fs.rmSync(LISTENER_CONF, { force: true });
    }
    throw fail(500, `nginx refused the status listener: ${t.stderr.trim().slice(-200)}`);
  }
  await run('systemctl', ['reload-or-restart', 'nginx']);
}

async function tunnelState() {
  const active = (await run('systemctl', ['is-active', TUNNEL_UNIT])).stdout.trim() === 'active';
  let mode = null;
  try {
    mode = fs.readFileSync(`/etc/systemd/system/${TUNNEL_UNIT}`, 'utf8').includes('tunnel --no-autoupdate run') ? 'named' : 'quick';
  } catch {
    mode = null;
  }
  let url = null;
  if (active && mode === 'quick') {
    const j = await run('journalctl', ['-u', TUNNEL_UNIT, '-o', 'cat', '--no-pager', '-n', '300']);
    const m = j.stdout.match(/https:\/\/[a-z0-9-]+\.trycloudflare\.com/g);
    url = m ? m[m.length - 1] : null;
  }
  const v = fs.existsSync(CLOUDFLARED_BIN) ? (await run(CLOUDFLARED_BIN, ['--version'])).stdout.trim().split('\n')[0] : null;
  return { installed: v, pinned: CLOUDFLARED.version, active, mode, url, port: LISTENER_PORT };
}
const HOSTING_JS = path.join(__dirname, 'hosting.js');

/** getent → { uid } | null (synchronous: hosting.clean's user check). */
function userInfoSync(name) {
  try {
    const f = execFileSync('getent', ['passwd', name], { encoding: 'utf8', env: { PATH: '/usr/bin:/bin' } }).trim().split(':');
    return { uid: Number(f[2]) };
  } catch {
    return null;
  }
}

/**
 * A pasted Cloudflare origin certificate: it must parse, be in date and its
 * key must belong to it. Written root-only to hosting's CERT_DIR.
 */
function writeSiteCert(slug, cert) {
  const crt = String(cert?.crt || '').trim();
  const key = String(cert?.key || '').trim();
  if (crt.length > 20_000 || key.length > 20_000 || !crt.includes('BEGIN CERTIFICATE') || !/BEGIN (EC |RSA )?PRIVATE KEY/.test(key)) throw fail(400, 'Origin certificate: paste the certificate and its private key (PEM).');
  let x;
  let k;
  try {
    x = new crypto.X509Certificate(crt);
    k = crypto.createPrivateKey(key);
  } catch {
    throw fail(400, "Origin certificate: that isn't a valid certificate / private key.");
  }
  if (!x.checkPrivateKey(k)) throw fail(400, "Origin certificate: the private key doesn't belong to that certificate.");
  if (new Date(x.validTo) < new Date()) throw fail(400, 'Origin certificate: it has expired.');
  fs.mkdirSync(hosting.CERT_DIR, { recursive: true, mode: 0o700 });
  for (const [ext, text] of [['crt', `${crt}\n`], ['key', `${key}\n`]]) {
    const f = path.join(hosting.CERT_DIR, `${slug}.${ext}`);
    fs.writeFileSync(`${f}.tmp`, text, { mode: 0o600 });
    fs.renameSync(`${f}.tmp`, f);
  }
}
const PROC_NAME_RE = /^[a-zA-Z0-9@._-]{1,100}$/;

/** Validate an update plan; site owners come from the FOLDER, never the request. */
async function cleanUpdatePlan(p) {
  const bad = (m) => {
    throw fail(400, `Update: ${m}`);
  };
  const plan = { apt: null, node: false, npm: [], reboot: null, behemothUnit: 'behemoth' };
  if (p?.apt != null) {
    if (!['security', 'all'].includes(p.apt)) bad('apt is security or all.');
    plan.apt = p.apt;
  }
  plan.node = p?.node === true;
  for (const s of (Array.isArray(p?.npm) ? p.npm : []).slice(0, 50)) {
    const dir = String(s.dir || '');
    if (!dir.startsWith('/') || dir.split('/').includes('..') || dir.includes('\0')) bad('a site folder is not an absolute path.');
    let real;
    try {
      real = fs.realpathSync(dir);
    } catch {
      bad(`${dir} doesn't exist.`);
    }
    if (!fs.existsSync(path.join(real, 'package.json'))) bad(`${real} has no package.json.`);
    const st = fs.statSync(real);
    // npm runs the packages' install scripts — never as root.
    if (st.uid === 0) bad(`${real} belongs to root — npm updates run as the folder's owner, and never as root. Give the site its own user.`);
    const pw = await run('getent', ['passwd', String(st.uid)]);
    const f = pw.stdout.trim().split(':');
    if (!pw.ok || f.length < 7) bad(`${real}: its owner (uid ${st.uid}) isn't a user on this server.`);
    const kind = ['systemd', 'pm2', 'none'].includes(s.process?.kind) ? s.process.kind : 'none';
    const name = kind === 'none' ? '' : String(s.process?.name || '');
    if (kind !== 'none' && !PROC_NAME_RE.test(name)) bad('a process name is invalid.');
    let healthUrl = null;
    if (s.healthUrl) {
      try {
        const u = new URL(String(s.healthUrl));
        if (!['http:', 'https:'].includes(u.protocol)) throw new Error();
        healthUrl = u.href;
      } catch {
        bad('a health check URL is invalid.');
      }
    }
    plan.npm.push({ site: String(s.site || path.basename(real)).slice(0, 80), dir: real, owner: { uid: st.uid, gid: st.gid, name: f[0], home: f[5] }, process: { kind, name }, healthUrl });
  }
  if (p?.reboot) {
    const minutes = Math.round(Number(p.reboot.minutes));
    if (!Number.isInteger(minutes) || minutes < 1 || minutes > 1440) bad('reboot in 1 to 1440 minutes.');
    plan.reboot = { minutes, always: p.reboot.always === true };
  }
  if (!plan.apt && !plan.node && !plan.npm.length) bad('nothing to update.');
  return plan;
}

/**
 * THIS HELPER HAS NO NETWORK (PrivateNetwork=yes in its unit — a root process
 * that talks to nobody). What must come from the internet is fetched by a
 * short TRANSIENT unit (systemd-run --wait — outside this sandbox), running
 * as the app's UNPRIVILEGED user (the owner of the staging folder) and only
 * able to write the downloads folder. This helper then reads the file — no
 * symlinks (O_NOFOLLOW), a regular file, ≤ 300 MB — and checks the SHA-256 IT
 * pins before anything is installed. The file is removed either way.
 * → the verified bytes. (Found by the tutorial recording, 2026-12-01: the
 * downloads used to be fetch() calls in here, which could never work.)
 */
const DOWNLOAD_MAX = 300 * 1024 * 1024;
const DOWNLOAD_JS = [
  'const [url, dest] = process.argv.slice(1);',
  "fetch(url, { redirect: 'follow', signal: AbortSignal.timeout(300000) })",
  "  .then(async (r) => { if (!r.ok) { console.error('HTTP ' + r.status); process.exit(2); }",
  "    require('fs').writeFileSync(dest, Buffer.from(await r.arrayBuffer()), { flag: 'wx', mode: 0o644 }); })",
  '  .catch((e) => { console.error(String((e.cause && e.cause.code) || e.message)); process.exit(3); });',
].join('\n');

async function download(url, sha256, label) {
  if (!/^https:\/\/[^\s]+$/.test(url) || !/^[0-9a-f]{64}$/.test(sha256)) throw fail(500, `Bad pinned download for ${label}.`);
  const owner = fs.statSync(STAGING); // the app user's staging folder (self-updates use it too)
  const dir = path.join(STAGING, 'downloads');
  fs.mkdirSync(dir, { recursive: true, mode: 0o750 });
  fs.chownSync(dir, owner.uid, owner.gid);
  const dest = path.join(dir, `${label}.${process.pid}.${Date.now()}`);
  try {
    const r = await run('systemd-run', [
      '--wait', '--collect', '--quiet', '--pipe', `--uid=${owner.uid}`, `--gid=${owner.gid}`,
      '--property=NoNewPrivileges=yes', '--property=ProtectSystem=strict', `--property=ReadWritePaths=${dir}`, '--property=PrivateTmp=yes', '--property=RuntimeMaxSec=330',
      '--', process.execPath, '-e', DOWNLOAD_JS, url, dest,
    ], { timeout: 340_000 });
    if (!r.ok) throw fail(502, `Downloading ${label}: ${r.stderr.trim().split('\n').pop() || 'failed'} — is this server online?`);
    let data;
    const fd = fs.openSync(dest, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
    try {
      const st = fs.fstatSync(fd);
      if (!st.isFile() || st.size > DOWNLOAD_MAX) throw fail(502, `${label}: the download isn't a plain file of a sane size.`);
      data = fs.readFileSync(fd);
    } finally {
      fs.closeSync(fd);
    }
    if (crypto.createHash('sha256').update(data).digest('hex') !== sha256) throw fail(502, `${label}: the download's SHA-256 doesn't match the pinned one — NOT installed.`);
    return data;
  } finally {
    fs.rmSync(dest, { force: true });
  }
}

/** Download one pinned tool (download() checks its SHA-256), install it root-owned 0755. */
async function installTool(name) {
  const t = BACKUP_TOOLS[name];
  const arch = { x64: 'amd64', arm64: 'arm64' }[process.arch];
  if (!arch) throw fail(400, `No ${name} build for ${process.arch}.`);
  const data = await download(t.url(arch), t.sha256[arch], name);
  fs.mkdirSync(BACKUP_BIN_DIR, { recursive: true, mode: 0o755 });
  const tmp = path.join(BACKUP_BIN_DIR, `.${name}.${process.pid}`);
  fs.writeFileSync(`${tmp}.download`, data, { mode: 0o600 });
  try {
    // restic ships as .bz2, rclone as a .zip (the binary inside a folder).
    const r = name === 'restic' ? execFileSync('bunzip2', ['-c', `${tmp}.download`], { maxBuffer: 256 * 1024 * 1024 }) : execFileSync('unzip', ['-p', `${tmp}.download`, `rclone-v${t.version}-linux-${arch}/rclone`], { maxBuffer: 256 * 1024 * 1024 });
    fs.writeFileSync(tmp, r, { mode: 0o755 });
    fs.renameSync(tmp, path.join(BACKUP_BIN_DIR, name));
  } finally {
    fs.rmSync(`${tmp}.download`, { force: true });
    fs.rmSync(tmp, { force: true });
  }
  return t.version;
}
const fail = (status, message, code) => Object.assign(new Error(message), { status, code });

function run(cmd, args, { timeout = 30_000 } = {}) {
  return new Promise((resolve) => {
    execFile(cmd, args, { timeout, maxBuffer: 8 * 1024 * 1024, env: { PATH: '/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin', LANG: 'C' } }, (err, stdout, stderr) =>
      resolve({ ok: !err, code: err?.code ?? 0, stdout: String(stdout || ''), stderr: String(stderr || err?.message || '') }),
    );
  });
}

// -----------------------------------------------------------------------------
// The code gate
// -----------------------------------------------------------------------------
let lastStep = 0; // a used code can't be used again
const failures = []; // times of wrong codes

function secret() {
  try {
    const st = fs.statSync(TOTP_FILE);
    // Refuse a secret anyone but root could read or change.
    if (st.uid !== 0 || st.mode & 0o077) throw fail(503, `${TOTP_FILE} must be owned by root with mode 600 — re-run deploy.sh.`, 'TOTP_PERMS');
    return fs.readFileSync(TOTP_FILE, 'utf8').trim();
  } catch (err) {
    if (err.status) throw err;
    throw fail(503, 'Server actions are not set up yet — run deploy.sh once over SSH and scan the "Behemoth server actions" QR code it shows.', 'TOTP_MISSING');
  }
}

function locked() {
  const cutoff = Date.now() - 15 * 60_000;
  while (failures.length && failures[0] < cutoff) failures.shift();
  return failures.length >= 5;
}

function checkCode(code, who) {
  if (locked()) throw fail(429, 'Too many wrong server codes — server actions are locked for 15 minutes.', 'LOCKED');
  const s = secret();
  const step = /^\d{6}$/.test(String(code || '')) ? totp.verify(s, String(code), { afterStep: lastStep }) : null;
  if (!step) {
    failures.push(Date.now());
    log(`${who}: WRONG server code (${failures.length} in 15 min)`);
    throw fail(403, 'Wrong or already-used server code (the "Behemoth server actions" entry in your authenticator).', 'BAD_CODE');
  }
  lastStep = step;
}

// -----------------------------------------------------------------------------
// Transient units (deploy / apt / run now)
// -----------------------------------------------------------------------------
// Every kind startUnit() makes — /job only reads OUR units' journal. (Backups,
// hosting and Docker installs were missing: their runs could never be read
// back, so a finished backup stayed "running" — found by the tutorial
// recording, 2026-12-02.)
const UNIT_RE = /^behemoth-(deploy|apt|run|site|update|hosting|docker-install|backup-(?:backup|restore))-\d{10,}\.service$/;

/**
 * Start a command as its own systemd unit. → unit name
 *   user        run as this user (systemd sets HOME / USER for it)
 *   cwd         working folder
 *   env         { KEY: value } extra environment
 *   timeoutMin  stop it after this many minutes
 */
async function startUnit(kind, argv, { user, cwd, env, timeoutMin } = {}) {
  const unit = `behemoth-${kind}-${Date.now()}.service`;
  const args = [
    '--unit', unit, '--quiet', '--property=TimeoutStartSec=1h', '--property=KillMode=mixed', `--description=Behemoth ${kind}`,
    ...(user ? [`--uid=${user}`] : []),
    ...(cwd ? [`--working-directory=${cwd}`] : []),
    ...Object.entries(env || {}).map(([k, v]) => `--setenv=${k}=${v}`),
    ...(timeoutMin ? [`--property=RuntimeMaxSec=${Math.round(timeoutMin * 60)}`] : []),
    '--', ...argv,
  ];
  const r = await run('systemd-run', args);
  if (!r.ok) throw fail(500, `Couldn't start the job: ${r.stderr.trim().slice(0, 300)}`);
  return unit;
}

async function job(unit, cursor) {
  if (!UNIT_RE.test(String(unit))) throw fail(400, 'Unknown job.');
  const show = await run('systemctl', ['show', unit, '--property=ActiveState,SubState,Result,ExecMainStatus,ExecMainStartTimestamp,ExecMainExitTimestamp', '--no-pager']);
  const props = Object.fromEntries(
    show.stdout
      .split('\n')
      .filter(Boolean)
      .map((l) => [l.slice(0, l.indexOf('=')), l.slice(l.indexOf('=') + 1)]),
  );
  const jArgs = ['-u', unit, '-o', 'cat', '--no-pager', '--show-cursor', '-n', cursor ? '5000' : '400'];
  if (cursor && /^[\w;=+\-]{10,600}$/.test(cursor)) jArgs.push(`--after-cursor=${cursor}`);
  const j = await run('journalctl', jArgs, { timeout: 20_000 });
  const lines = j.stdout.split('\n');
  let next = cursor || null;
  const last = lines.length > 1 ? lines[lines.length - 2] : '';
  if (last.startsWith('-- cursor: ')) {
    next = last.slice(11);
    lines.splice(lines.length - 2, 1);
  }
  const done = props.ActiveState === 'inactive' || props.ActiveState === 'failed';
  return {
    unit,
    state: props.ActiveState || 'unknown',
    result: props.Result || null,
    exitCode: props.ExecMainStatus != null ? Number(props.ExecMainStatus) : null,
    done,
    ok: done ? props.Result === 'success' && Number(props.ExecMainStatus) === 0 : null,
    startedAt: props.ExecMainStartTimestamp || null,
    endedAt: props.ExecMainExitTimestamp || null,
    lines: lines.filter((l) => l !== '').slice(-2000),
    cursor: next,
  };
}

// -----------------------------------------------------------------------------
// Scheduled jobs: crontabs + systemd timers
// -----------------------------------------------------------------------------
const idOf = (s) => crypto.createHash('sha256').update(s).digest('hex').slice(0, 16);

function cronFiles() {
  const out = [];
  const add = (file, user) => {
    try {
      out.push({ file, user, text: fs.readFileSync(file, 'utf8') });
    } catch {
      /* missing */
    }
  };
  add('/etc/crontab', null);
  for (const dir of ['/etc/cron.d']) {
    try {
      for (const f of fs.readdirSync(dir)) if (!f.startsWith('.') && !f.endsWith('~')) add(path.join(dir, f), null);
    } catch {
      /* none */
    }
  }
  try {
    for (const u of fs.readdirSync('/var/spool/cron/crontabs')) add(path.join('/var/spool/cron/crontabs', u), u);
  } catch {
    /* none */
  }
  return out;
}

/** Every active cron line: { id, file, user, schedule, command }. */
function cronJobs() {
  const jobs = [];
  for (const f of cronFiles()) {
    for (const raw of f.text.split('\n')) {
      const line = raw.trim();
      if (!line || line.startsWith('#') || /^[A-Za-z_][A-Za-z0-9_]*\s*=/.test(line)) continue; // comments, VAR=value
      const parts = line.split(/\s+/);
      let schedule;
      let rest;
      if (parts[0].startsWith('@')) {
        schedule = parts[0];
        rest = parts.slice(1);
      } else {
        schedule = parts.slice(0, 5).join(' ');
        rest = parts.slice(5);
      }
      // System crontabs name the user; user crontabs don't.
      const user = f.user || rest.shift();
      const command = rest.join(' ');
      if (!user || !command) continue;
      jobs.push({ id: `cron:${idOf(`${f.file}\n${line}`)}`, kind: 'cron', file: f.file, user, schedule, command });
    }
  }
  return jobs;
}

async function timers() {
  const r = await run('systemctl', ['list-timers', '--all', '--output=json', '--no-pager']);
  let list = [];
  try {
    list = JSON.parse(r.stdout || '[]');
  } catch {
    return [];
  }
  const out = [];
  for (const t of list) {
    const service = t.activates;
    if (!service || !/^[\w@.:-]+\.service$/.test(service)) continue;
    const s = await run('systemctl', ['show', service, '--property=Result,ExecMainStatus,ExecMainExitTimestamp,ActiveState,Description', '--no-pager']);
    const p = Object.fromEntries(
      s.stdout
        .split('\n')
        .filter(Boolean)
        .map((l) => [l.slice(0, l.indexOf('=')), l.slice(l.indexOf('=') + 1)]),
    );
    out.push({
      id: `timer:${t.unit}`,
      kind: 'timer',
      timer: t.unit,
      service,
      description: p.Description || '',
      // systemd's JSON times are microseconds since the epoch (0 / null = never)
      next: t.next ? new Date(Number(t.next) / 1000).toISOString() : null,
      last: t.last ? new Date(Number(t.last) / 1000).toISOString() : null,
      result: p.Result || null,
      exitCode: p.ExecMainStatus != null ? Number(p.ExecMainStatus) : null,
      running: p.ActiveState === 'activating' || p.ActiveState === 'active',
    });
  }
  return out;
}

// -----------------------------------------------------------------------------
// Site deploys — the allow-list
// -----------------------------------------------------------------------------
const ID_RE = /^[0-9a-f]{24}$/;
const USER_RE = /^[a-z_][a-z0-9_-]{0,31}$/;
const ENV_KEY_RE = /^[A-Z_][A-Z0-9_]{0,63}$/;

/**
 * SECURITY: environment variables a deploy config may NOT set.
 * These change WHAT a program runs or loads (not just its settings): e.g.
 * BASH_ENV makes every bash script source a file first, LD_PRELOAD loads a
 * library into every program, PATH / HOME / GIT_* decide which binaries and
 * config files are used. Behemoth (the unprivileged process) sends the
 * config for approval and a person approves it with a server code — but the
 * code doesn't prove the person SAW these values, so a hijacked Behemoth could
 * slip one in next to a perfectly safe, root-owned script. Refused at
 * approval AND re-checked at every run (older entries on disk).
 * Keep identical in ops-helper/helper.js and agent/lib/allow.js.
 */
const RISKY_ENV = new Set(['PATH', 'HOME', 'USER', 'LOGNAME', 'SHELL', 'TMPDIR', 'BASH_ENV', 'ENV', 'SHELLOPTS', 'BASHOPTS', 'PS4', 'IFS', 'PROMPT_COMMAND', 'GLOBIGNORE', 'CDPATH', 'NODE_OPTIONS', 'NODE_PATH', 'NODE_EXTRA_CA_CERTS', 'PERL5OPT', 'PERL5LIB', 'PERLLIB', 'PERL5DB', 'RUBYOPT', 'RUBYLIB', 'GEM_HOME', 'GEM_PATH', 'BUNDLE_GEMFILE', 'GCONV_PATH', 'LOCPATH', 'NLSPATH', 'HOSTALIASES', 'RESOLV_HOST_CONF', 'JAVA_TOOL_OPTIONS', '_JAVA_OPTIONS', 'JDK_JAVA_OPTIONS', 'CLASSPATH', 'PHPRC', 'PHP_INI_SCAN_DIR', 'XDG_CONFIG_HOME', 'XDG_DATA_HOME', 'XDG_CONFIG_DIRS', 'XDG_DATA_DIRS', 'SSH_ASKPASS', 'SUDO_ASKPASS', 'EDITOR', 'VISUAL', 'PAGER', 'LESSOPEN', 'LESSCLOSE', 'MANPAGER', 'BROWSER', 'DOTNET_STARTUP_HOOKS', 'OPENSSL_CONF', 'OPENSSL_ENGINES', 'SYSTEMD_EDITOR', 'SYSTEMD_PAGER']);
const RISKY_PREFIXES = ['LD_', 'DYLD_', 'GIT_', 'NPM_CONFIG_', 'YARN_', 'PYTHON', 'MALLOC_', 'GLIBC_', 'BASH_FUNC_', 'COMPOSER_', 'CARGO_', 'RUSTC', 'GO'];
// Harmless names those prefixes would also catch.
const SAFE_ENV = new Set(['PYTHONUNBUFFERED', 'PYTHONDONTWRITEBYTECODE', 'PYTHONIOENCODING', 'GOMAXPROCS', 'GOGC']);
function riskyEnv(k) {
  if (SAFE_ENV.has(k)) return false;
  return RISKY_ENV.has(k) || RISKY_PREFIXES.some((p) => k.startsWith(p));
}

/** Every env name in a stored / sent config, checked → throws 400 naming the first risky one. */
function checkEnvNames(env) {
  for (const k of Object.keys(env || {})) {
    if (riskyEnv(k)) throw fail(400, `Environment: ${k} can't be set for a deploy — it changes which programs or files run (set it inside the script instead).`);
  }
}

/**
 * A ROOT run's working folder: like the script, it and every folder above it
 * must be root-owned and not writable by group / others — scripts often run
 * ./something or read ./.env from there.
 */
function checkRootCwd(cwd) {
  for (let p = fs.realpathSync(cwd); ; p = path.dirname(p)) {
    const s = fs.statSync(p);
    if (s.uid !== 0 || s.mode & 0o022) throw fail(400, `Running as root needs the working folder ${p} to be owned by root and not writable by group / others.`);
    if (p === '/') break;
  }
}

/** A system user → { uid, gid, home } (getent), or a 400. */
async function userInfo(name) {
  if (!USER_RE.test(String(name))) throw fail(400, 'Run as: a Linux user name (e.g. www-data, deploy).');
  const r = await run('getent', ['passwd', name]);
  const f = r.stdout.trim().split(':');
  if (!r.ok || f.length < 7) throw fail(400, `There's no user "${name}" on this server.`);
  return { uid: Number(f[2]), gid: Number(f[3]), home: f[5] };
}

/**
 * Is this script safe to run as `user`? Throws a 400 saying why not.
 * Re-checked at every run (the file could have changed since approval).
 */
async function checkScript(script, user) {
  if (!String(script).startsWith('/')) throw fail(400, 'Script: an absolute path.');
  let real;
  try {
    real = fs.realpathSync(script);
  } catch {
    throw fail(400, `${script} doesn't exist.`);
  }
  const st = fs.statSync(real);
  if (!st.isFile()) throw fail(400, `${real} is not a file.`);
  if (!(st.mode & 0o111)) throw fail(400, `${real} isn't executable — chmod +x it (and give it a #! line, e.g. #!/bin/bash or #!/usr/bin/env python3).`);
  if (st.mode & 0o002) throw fail(400, `${real} is writable by everyone — anyone could change what runs. chmod o-w it.`);
  const u = await userInfo(user);
  if (u.uid === 0) {
    // As root: nothing on the path may be changeable by anyone but root.
    for (let p = real; ; p = path.dirname(p)) {
      const s = fs.statSync(p);
      if (s.uid !== 0 || s.mode & 0o022) throw fail(400, `Running as root needs ${p} to be owned by root and not writable by group / others.`);
      if (p === '/') break;
    }
  } else {
    if (st.uid !== 0 && st.uid !== u.uid) throw fail(400, `${real} belongs to another user — it must belong to root or to ${user} (who it runs as).`);
    if (fs.statSync(path.dirname(real)).mode & 0o002 && !(fs.statSync(path.dirname(real)).mode & 0o1000)) throw fail(400, `${path.dirname(real)} is writable by everyone — keep deploy scripts somewhere safer.`);
  }
  return real;
}

/** Validate + normalise a config sent for approval. */
async function cleanTarget(t) {
  const id = String(t?.id || '');
  if (!ID_RE.test(id)) throw fail(400, 'Bad deploy config id.');
  const user = String(t.user || '');
  const script = await checkScript(String(t.script || ''), user);
  const cwd = String(t.cwd || path.dirname(script));
  if (!cwd.startsWith('/') || !fs.existsSync(cwd) || !fs.statSync(cwd).isDirectory()) throw fail(400, `Working folder ${cwd} doesn't exist.`);
  const timeoutMin = Math.round(Number(t.timeoutMin) || 30);
  if (timeoutMin < 1 || timeoutMin > 240) throw fail(400, 'Time limit: 1 to 240 minutes.');
  const env = {};
  for (const [k, v] of Object.entries(t.env || {})) {
    if (!ENV_KEY_RE.test(k)) throw fail(400, `Environment: "${k}" isn't a valid name (A-Z, 0-9, _).`);
    const val = String(v);
    if (val.length > 500 || /[\r\n\0]/.test(val)) throw fail(400, `Environment: ${k}'s value must be one line (max 500 characters).`);
    env[k] = val;
  }
  if (Object.keys(env).length > 30) throw fail(400, 'Environment: at most 30 variables.');
  checkEnvNames(env);
  if ((await userInfo(user)).uid === 0) checkRootCwd(cwd);
  return { id, siteId: String(t.siteId || '').slice(0, 24), name: String(t.name || '').slice(0, 60), script, cwd, user, timeoutMin, env };
}

/**
 * Fingerprint of a config AS BEHEMOTH SENT IT (before paths are resolved) —
 * Behemoth computes the same from its own copy (server/src/sites/deploys.js
 * configHash — keep the two identical) to tell "approved" from "changed
 * since approval".
 */
const sentHash = (t) =>
  crypto
    .createHash('sha256')
    .update(JSON.stringify([String(t.script || ''), String(t.cwd || ''), String(t.user || ''), Math.round(Number(t.timeoutMin) || 30), Object.entries(t.env || {}).map(([k, v]) => [k, String(v)]).sort()]))
    .digest('hex')
    .slice(0, 16);

function readTargets() {
  let names = [];
  try {
    names = fs.readdirSync(TARGETS_DIR).filter((f) => /^[0-9a-f]{24}\.json$/.test(f));
  } catch {
    return [];
  }
  const out = [];
  for (const f of names) {
    try {
      const t = JSON.parse(fs.readFileSync(path.join(TARGETS_DIR, f), 'utf8'));
      out.push(t);
    } catch {
      /* unreadable → not approved */
    }
  }
  return out;
}

function writeTarget(t) {
  fs.mkdirSync(TARGETS_DIR, { recursive: true, mode: 0o700 });
  const file = path.join(TARGETS_DIR, `${t.id}.json`);
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(t, null, 2), { mode: 0o600 });
  fs.renameSync(tmp, file);
}

// -----------------------------------------------------------------------------
// Self-update (signed releases)
// -----------------------------------------------------------------------------
const cmpVersion = (a, b) => {
  const pa = String(a).split(/[.-]/).map((x) => (/^\d+$/.test(x) ? Number(x) : x));
  const pb = String(b).split(/[.-]/).map((x) => (/^\d+$/.test(x) ? Number(x) : x));
  for (let i = 0; i < 3; i += 1) if (pa[i] !== pb[i]) return pa[i] > pb[i] ? 1 : -1;
  // 1.2.0 > 1.2.0-rc.1
  if (pa.length !== pb.length) return pa.length < pb.length ? 1 : -1;
  return 0;
};

function currentVersion() {
  try {
    return JSON.parse(fs.readFileSync(path.join(BEHEMOTH_ROOT, 'server', 'package.json'), 'utf8')).version || '0.0.0';
  } catch {
    return '0.0.0';
  }
}

function releaseKey() {
  let st;
  try {
    st = fs.statSync(RELEASE_KEY);
  } catch {
    throw fail(409, `No release key on this server (${RELEASE_KEY}) — deploy.sh installs it from the repository's deploy/release-key.pub.`, 'NO_RELEASE_KEY');
  }
  if (st.uid !== 0 || st.mode & 0o022) throw fail(503, `${RELEASE_KEY} must be owned by root and not writable by others.`);
  return fs.readFileSync(RELEASE_KEY, 'utf8');
}

/** Check the staged release; → { tarball, signer } (throws on anything wrong). */
function checkRelease(version) {
  const tarball = path.join(STAGING, `behemoth-v${version}.tar.gz`);
  const sigFile = `${tarball}.minisig`;
  let st;
  try {
    st = fs.statSync(tarball);
  } catch {
    throw fail(404, `Release ${version} hasn't been downloaded yet.`);
  }
  if (!st.isFile() || st.size > 300 * 1024 * 1024) throw fail(400, 'The downloaded release is not a sane file.');
  const data = fs.readFileSync(tarball);
  const r = minisign.verify({ publicKey: releaseKey(), signature: fs.readFileSync(sigFile, 'utf8'), data });
  if (r.trustedComment !== `behemoth v${version}`) throw fail(400, `The signature is for "${r.trustedComment}", not "behemoth v${version}".`, 'BAD_SIGNATURE');
  return { tarball, data, signer: r.keyId };
}

// -----------------------------------------------------------------------------
// HTTP over the socket
// -----------------------------------------------------------------------------
function jsonBody(req) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on('data', (c) => {
      size += c.length;
      if (size > 64 * 1024) {
        reject(fail(413, 'Request too big.'));
        req.destroy();
      } else chunks.push(c);
    });
    req.on('end', () => {
      try {
        resolve(chunks.length ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : {});
      } catch {
        reject(fail(400, 'Bad JSON.'));
      }
    });
    req.on('error', reject);
  });
}
const send = (res, status, obj) => {
  res.writeHead(status, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify(obj));
};

async function rebootState() {
  // A scheduled shutdown shows up in /run/systemd/shutdown/scheduled (USEC=…).
  try {
    const t = fs.readFileSync('/run/systemd/shutdown/scheduled', 'utf8');
    const usec = Number((t.match(/USEC=(\d+)/) || [])[1]);
    const mode = (t.match(/MODE=(\w+)/) || [])[1];
    return usec ? { scheduledAt: new Date(usec / 1000).toISOString(), mode } : null;
  } catch {
    return null;
  }
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://helper');
  const who = String(req.headers['x-behemoth-user'] || '?').replace(/[^\w.@-]/g, '').slice(0, 60) || '?';
  const route = `${req.method} ${url.pathname}`;
  try {
    let out;
    switch (route) {
      case 'GET /status': {
        let enrolled = true;
        try {
          secret();
        } catch {
          enrolled = false;
        }
        out = { totpEnrolled: enrolled, locked: locked(), reboot: await rebootState(), deployScript: fs.existsSync(DEPLOY_SCRIPT) };
        break;
      }
      // Vault app: ONLY checks a "Behemoth server actions" code (same lock, same
      // replay guard, same 5-wrong-codes lock-out) — runs nothing. Behemoth
      // unlocks the Vault for a few minutes when this says yes.
      case 'POST /verify': {
        const b = await jsonBody(req);
        checkCode(b.code, who);
        log(`${who}: server code OK (vault unlock)`);
        out = { ok: true };
        break;
      }
      case 'GET /cron':
        out = { cron: cronJobs(), timers: await timers() };
        break;
      case 'GET /job':
        out = await job(url.searchParams.get('unit'), url.searchParams.get('cursor'));
        break;
      case 'POST /deploy': {
        const b = await jsonBody(req);
        // Check the request BEFORE the code, so a typo doesn't burn a good code.
        const ref = b.ref ? String(b.ref) : '';
        if (ref && !/^[0-9a-f]{7,40}$/.test(ref)) throw fail(400, 'A commit id is 7-40 hex characters.');
        if (!fs.existsSync(DEPLOY_SCRIPT)) throw fail(500, `${DEPLOY_SCRIPT} not found.`);
        checkCode(b.code, who);
        const args = ref ? ['--ref', ref] : [];
        const unit = await startUnit('deploy', ['/bin/bash', DEPLOY_SCRIPT, ...args]);
        log(`${who}: deploy${args.length ? ` ${args.join(' ')}` : ''} → ${unit}`);
        out = { unit };
        break;
      }
      case 'GET /backup/jobs':
        out = { jobs: backupJobs() };
        break;
      case 'POST /backup/approve': {
        const b = await jsonBody(req);
        const spec = cleanBackupJob(b.job); // checks BEFORE the code
        const fp = String(b.fingerprint || '');
        if (!/^[0-9a-f]{16}$/.test(fp)) throw fail(400, 'Bad fingerprint.');
        checkCode(b.code, who);
        fs.mkdirSync(BACKUP_JOBS_DIR, { recursive: true, mode: 0o700 });
        const file = path.join(BACKUP_JOBS_DIR, `${spec.id}.json`);
        fs.writeFileSync(`${file}.tmp`, JSON.stringify(spec), { mode: 0o600 });
        fs.renameSync(`${file}.tmp`, file);
        const meta = { id: spec.id, name: spec.name, fingerprint: fp, approvedBy: who, approvedAt: new Date().toISOString(), paths: spec.sources.paths, dumps: spec.sources.dumps.map((d) => d.name), destination: spec.repo.url.replace(/:\/\/[^@/]*@/, '://') };
        fs.writeFileSync(path.join(BACKUP_JOBS_DIR, `${spec.id}.meta.json`), JSON.stringify(meta), { mode: 0o600 });
        log(`${who}: approved backup job ${spec.id} "${spec.name}" (${spec.sources.paths.length} paths, ${spec.sources.dumps.length} databases → ${meta.destination})`);
        out = { job: meta };
        break;
      }
      case 'POST /backup/forget': {
        const b = await jsonBody(req);
        const id = String(b.id || '');
        if (!/^[0-9a-f]{24}$/.test(id)) throw fail(400, 'Bad job id.');
        for (const f of [`${id}.json`, `${id}.meta.json`]) fs.rmSync(path.join(BACKUP_JOBS_DIR, f), { force: true });
        log(`${who}: backup job ${id} taken off the allow-list`);
        out = { ok: true };
        break;
      }
      case 'POST /backup/start': {
        const b = await jsonBody(req);
        const id = String(b.id || '');
        const op = String(b.op || '');
        if (!/^[0-9a-f]{24}$/.test(id) || !['backup', 'restore'].includes(op)) throw fail(400, 'Bad backup request.');
        const meta = backupJobs().find((x) => x.id === id);
        if (!meta) throw fail(404, "That backup job isn't approved on this server (Backups → Approve).", 'NOT_APPROVED');
        if (meta.fingerprint !== String(b.fingerprint || '')) throw fail(409, 'The job changed since it was approved — approve it again.', 'CHANGED');
        const env = {};
        if (op === 'restore') {
          const r = b.restore || {};
          if (!/^[0-9a-f]{8,64}$/.test(String(r.snapshot || ''))) throw fail(400, 'Pick a snapshot.');
          const dbs = (Array.isArray(r.databases) ? r.databases : []).map((d) => ({ name: String(d.name || ''), mode: d.mode === 'replace' ? 'replace' : 'new' }));
          if (dbs.some((d) => !/^[\w.-]{1,80}$/.test(d.name))) throw fail(400, 'Bad database name.');
          checkCode(b.code, who); // writing anywhere as root → a code each time
          env.BHM_RESTORE = JSON.stringify({ snapshot: r.snapshot, inPlace: Boolean(r.inPlace), onlyDatabases: Boolean(r.onlyDatabases), databases: dbs });
        }
        const unit = await startUnit(`backup-${op}`, [process.execPath, BACKUP_JS, op, '--job', id], { env, timeoutMin: 24 * 60 });
        log(`${who}: backup ${op} of "${meta.name}" → ${unit}`);
        out = { unit };
        break;
      }
      case 'POST /update': {
        const b = await jsonBody(req);
        const plan = await cleanUpdatePlan(b.plan); // checks BEFORE the code
        const busy = await run('systemctl', ['list-units', '--type=service', '--state=active', '--no-legend', '--plain', 'behemoth-update-*']);
        if (busy.stdout.trim()) throw fail(409, 'An update is already running.', 'BUSY');
        checkCode(b.code, who);
        const unit = await startUnit('update', [process.execPath, UPDATE_JS], { env: { BHM_UPDATE: JSON.stringify(plan) }, timeoutMin: 3 * 60 });
        log(`${who}: update ${JSON.stringify({ apt: plan.apt, node: plan.node, npm: plan.npm.map((s) => s.site), reboot: plan.reboot })} → ${unit}`);
        out = { unit };
        break;
      }
      case 'POST /hosting/apply': {
        const b = await jsonBody(req);
        // Checks BEFORE the code (a bad request doesn't cost one): fields,
        // folders, the app's program + user.
        const spec = hosting.clean(b.spec, { fsCheck: true, userInfo: userInfoSync });
        const busy = await run('systemctl', ['list-units', '--type=service', '--state=active', '--no-legend', '--plain', 'behemoth-hosting-*']);
        if (busy.stdout.trim()) throw fail(409, 'A hosting change is already running.', 'BUSY');
        checkCode(b.code, who);
        if (spec.https === 'cloudflare' && b.cert) writeSiteCert(spec.slug, b.cert);
        const unit = await startUnit('hosting', [process.execPath, HOSTING_JS], { env: { BHM_HOSTING: JSON.stringify({ op: 'apply', spec }) }, timeoutMin: 30 });
        log(`${who}: hosting ${spec.slug} (${spec.type}, ${spec.https}, ${spec.domain}) → ${unit}`);
        out = { unit };
        break;
      }
      case 'POST /hosting/remove': {
        const b = await jsonBody(req);
        const slug = String(b.slug || '');
        if (!hosting.SLUG_RE.test(slug)) throw fail(400, 'Bad site slug.');
        checkCode(b.code, who);
        const unit = await startUnit('hosting', [process.execPath, HOSTING_JS], { env: { BHM_HOSTING: JSON.stringify({ op: 'remove', spec: { slug } }) }, timeoutMin: 10 });
        log(`${who}: hosting remove ${slug} → ${unit}`);
        out = { unit };
        break;
      }
      case 'POST /docker/install': {
        const b = await jsonBody(req);
        const busy = await run('systemctl', ['list-units', '--type=service', '--state=active', '--no-legend', '--plain', 'behemoth-docker-install-*']);
        if (busy.stdout.trim()) throw fail(409, 'Docker is already being installed.', 'BUSY');
        checkCode(b.code, who);
        const unit = await startUnit('docker-install', ['/bin/bash', path.join(__dirname, 'docker-install.sh'), BEHEMOTH_ROOT, process.execPath, GROUP], { timeoutMin: 30 });
        log(`${who}: installing Docker (Vessels) → ${unit}`);
        out = { unit };
        break;
      }
      case 'GET /tunnel':
        out = await tunnelState();
        break;
      case 'POST /tunnel/start': {
        const b = await jsonBody(req);
        const mode = b.mode === 'named' ? 'named' : 'quick';
        if (mode === 'named' && !TOKEN_RE.test(String(b.token || ''))) throw fail(400, 'Paste the tunnel token from Cloudflare (Zero Trust → Networks → Tunnels → your tunnel → the install command\'s long token).');
        checkCode(b.code, who);
        await installCloudflared();
        await ensureListener();
        if (mode === 'named') fs.writeFileSync(TUNNEL_ENV, `TUNNEL_TOKEN=${b.token}\n`, { mode: 0o600 });
        else fs.rmSync(TUNNEL_ENV, { force: true });
        fs.writeFileSync(`/etc/systemd/system/${TUNNEL_UNIT}`, tunnelUnit(mode), { mode: 0o644 });
        await run('systemctl', ['daemon-reload']);
        await run('systemctl', ['enable', TUNNEL_UNIT]);
        const r = await run('systemctl', ['restart', TUNNEL_UNIT]);
        if (!r.ok) throw fail(500, `Starting the tunnel failed: ${r.stderr.trim().slice(-300)}`);
        log(`${who}: status tunnel started (${mode})`);
        out = await tunnelState();
        break;
      }
      case 'POST /tunnel/stop': {
        const b = await jsonBody(req);
        checkCode(b.code, who);
        await run('systemctl', ['disable', '--now', TUNNEL_UNIT]);
        fs.rmSync(`/etc/systemd/system/${TUNNEL_UNIT}`, { force: true });
        fs.rmSync(TUNNEL_ENV, { force: true });
        await run('systemctl', ['daemon-reload']);
        log(`${who}: status tunnel stopped`);
        out = await tunnelState();
        break;
      }
      case 'POST /backup/install-tools': {
        const b = await jsonBody(req);
        checkCode(b.code, who);
        const done = {};
        // restic ships as .bz2, rclone as a .zip: their unpackers first (a server
        // installed before install.sh added them may not have them).
        const missing = ['bzip2', 'unzip'].filter((p) => !['/usr/bin', '/bin'].some((d) => fs.existsSync(path.join(d, p === 'bzip2' ? 'bunzip2' : p))));
        if (missing.length) {
          const a = await run('systemd-run', ['--wait', '--collect', '--quiet', '--pipe', '--setenv=DEBIAN_FRONTEND=noninteractive', '--', 'apt-get', 'install', '-y', '--no-install-recommends', ...missing], { timeout: 330_000 });
          if (!a.ok) throw fail(502, `Installing ${missing.join(' + ')} (to unpack the tools) failed: ${a.stderr.trim().slice(-200)}`);
        }
        for (const name of ['restic', 'rclone']) done[name] = await installTool(name);
        if (!['/usr/bin/mongodump', path.join(BACKUP_BIN_DIR, 'mongodump')].some((p) => fs.existsSync(p))) {
          // apt needs the network: its own transient unit (this helper has none).
          const a = await run('systemd-run', ['--wait', '--collect', '--quiet', '--pipe', '--setenv=DEBIAN_FRONTEND=noninteractive', '--', 'apt-get', 'install', '-y', '--no-install-recommends', 'mongodb-database-tools'], { timeout: 330_000 });
          done.mongodump = a.ok ? 'installed (apt)' : `not installed — add MongoDB's apt repository first (${a.stderr.trim().slice(-160)})`;
        } else done.mongodump = 'already there';
        log(`${who}: installed backup tools ${JSON.stringify(done)}`);
        out = { tools: done };
        break;
      }
      case 'GET /deploy-targets':
        out = { targets: readTargets() };
        break;
      case 'POST /deploy-target/approve': {
        const b = await jsonBody(req);
        const t = await cleanTarget(b.target); // checks BEFORE the code
        checkCode(b.code, who);
        const entry = { ...t, sentHash: sentHash(b.target), approvedBy: who, approvedAt: new Date().toISOString() };
        writeTarget(entry);
        log(`${who}: approved deploy config ${t.id} (${t.script} as ${t.user})`);
        out = { target: entry };
        break;
      }
      case 'POST /deploy-target/remove': {
        const b = await jsonBody(req);
        const id = String(b.id || '');
        if (!ID_RE.test(id)) throw fail(400, 'Bad deploy config id.');
        checkCode(b.code, who);
        fs.rmSync(path.join(TARGETS_DIR, `${id}.json`), { force: true });
        log(`${who}: removed deploy config ${id}`);
        out = { ok: true };
        break;
      }
      case 'POST /site-deploy': {
        const b = await jsonBody(req);
        const id = String(b.id || '');
        // What runs comes from the root allow-list on disk — never the request.
        const t = readTargets().find((x) => x.id === id);
        if (!t) throw fail(404, "That deploy config isn't approved on this server.", 'NOT_APPROVED');
        await checkScript(t.script, t.user); // still safe? (it may have changed)
        checkEnvNames(t.env); // an entry approved before this check existed
        if ((await userInfo(t.user)).uid === 0) checkRootCwd(t.cwd);
        checkCode(b.code, who);
        const unit = await startUnit('site', [t.script], { user: t.user, cwd: t.cwd, env: t.env, timeoutMin: t.timeoutMin });
        log(`${who}: site deploy ${t.name || t.id}: ${t.script} as ${t.user} → ${unit}`);
        out = { unit, sentHash: t.sentHash };
        break;
      }
      case 'GET /release-key': {
        // Which key this server trusts (for the Deploy app) — public info.
        try {
          const key = releaseKey();
          out = { installed: true, keyId: key.match(/minisign public key ([0-9A-F]+)/)?.[1] || null };
        } catch (err) {
          out = { installed: false, reason: err.message };
        }
        out.current = currentVersion();
        break;
      }
      case 'POST /self-update': {
        const b = await jsonBody(req);
        const version = String(b.version || '');
        if (!VERSION_RE.test(version)) throw fail(400, 'A version looks like 1.4.0.');
        const now = currentVersion();
        if (cmpVersion(version, now) <= 0) throw fail(409, `${version} isn't newer than the running ${now} — to go back, use Roll back.`);
        const { data, signer } = checkRelease(version); // signature BEFORE the code
        checkCode(b.code, who);
        // Unpack root-owned (from the verified bytes, not the file again).
        const dest = path.join(UPDATE_SRC, version);
        fs.rmSync(dest, { recursive: true, force: true });
        fs.mkdirSync(dest, { recursive: true, mode: 0o755 });
        const tmp = path.join(UPDATE_SRC, `.v${version}.${process.pid}.tar.gz`);
        fs.writeFileSync(tmp, data, { mode: 0o600 });
        // GNU tar refuses absolute paths and ".." members by default.
        const x = await run('tar', ['-xzf', tmp, '-C', dest, '--strip-components=1', '--no-same-owner', '--no-same-permissions'], { timeout: 120_000 });
        fs.rmSync(tmp, { force: true });
        if (!x.ok) throw fail(500, `Couldn't unpack the release: ${x.stderr.trim().slice(0, 200)}`);
        if (!fs.existsSync(path.join(dest, 'deploy.sh'))) throw fail(500, 'The release has no deploy.sh.');
        const unit = await startUnit('update', ['/bin/bash', path.join(dest, 'deploy.sh'), '--from-dir', dest]);
        log(`${who}: self-update ${now} → ${version} (signed by ${signer}) → ${unit}`);
        out = { unit, from: now, to: version, signer };
        break;
      }
      case 'POST /apt': {
        const b = await jsonBody(req);
        checkCode(b.code, who);
        // Fixed command lines. security = Ubuntu's unattended-upgrade (security
        // pockets only); all = every upgrade, keeping existing config files.
        const script =
          b.mode === 'all'
            ? 'apt-get update && DEBIAN_FRONTEND=noninteractive apt-get -y -o Dpkg::Options::=--force-confdef -o Dpkg::Options::=--force-confold upgrade'
            : 'apt-get update && unattended-upgrade -v';
        const unit = await startUnit('apt', ['/bin/sh', '-c', script]);
        log(`${who}: apt ${b.mode === 'all' ? 'upgrade (all)' : 'security updates'} → ${unit}`);
        out = { unit };
        break;
      }
      case 'POST /reboot': {
        const b = await jsonBody(req);
        const minutes = Math.round(Number(b.minutes));
        if (!Number.isInteger(minutes) || minutes < 1 || minutes > 1440) throw fail(400, 'Reboot in 1 to 1440 minutes.');
        checkCode(b.code, who);
        const r = await run('shutdown', ['-r', `+${minutes}`, `Behemoth: reboot requested by ${who}`]);
        if (!r.ok) throw fail(500, `shutdown failed: ${r.stderr.trim().slice(0, 200)}`);
        log(`${who}: reboot in ${minutes} min`);
        out = { reboot: await rebootState() };
        break;
      }
      case 'POST /reboot/cancel': {
        const b = await jsonBody(req);
        checkCode(b.code, who);
        await run('shutdown', ['-c', `Behemoth: reboot cancelled by ${who}`]);
        log(`${who}: reboot cancelled`);
        out = { reboot: await rebootState() };
        break;
      }
      case 'POST /run': {
        const b = await jsonBody(req);
        const id = String(b.id || '');
        let unit;
        if (id.startsWith('timer:')) {
          const t = (await timers()).find((x) => x.id === id);
          if (!t) throw fail(404, 'No such timer.');
          checkCode(b.code, who);
          const r = await run('systemctl', ['start', '--no-block', t.service]);
          if (!r.ok) throw fail(500, `systemctl start failed: ${r.stderr.trim().slice(0, 200)}`);
          out = { service: t.service };
          log(`${who}: run now ${t.service}`);
        } else if (id.startsWith('cron:')) {
          // The command comes from the crontab on disk — never from the request.
          const j = cronJobs().find((x) => x.id === id);
          if (!j) throw fail(404, 'No such cron job (the crontab may have changed — refresh).');
          checkCode(b.code, who);
          unit = await startUnit('run', ['/bin/sh', '-c', j.command], { user: j.user });
          out = { unit };
          log(`${who}: run now cron "${j.command.slice(0, 120)}" as ${j.user} → ${unit}`);
        } else throw fail(400, 'Unknown job.');
        break;
      }
      default:
        return send(res, 404, { error: 'Unknown operation.' });
    }
    return send(res, 200, out);
  } catch (err) {
    if (!err.status) log(`ERROR ${route}: ${err.stack || err.message}`);
    return send(res, err.status || 500, { error: err.status ? err.message : 'The ops helper hit an error.', code: err.code });
  }
});

// --- Socket: remove a stale one, listen, then 0660 root:<app group> -----------
fs.mkdirSync(path.dirname(SOCKET), { recursive: true });
try {
  fs.unlinkSync(SOCKET);
} catch {
  /* none */
}
server.listen(SOCKET, () => {
  try {
    // OPS_SOCKET_GID (a number) is for testing off-Linux, where there's no getent.
    const gid = process.env.OPS_SOCKET_GID ? Number(process.env.OPS_SOCKET_GID) : Number(execFileSync('getent', ['group', GROUP]).toString().split(':')[2]);
    if (!Number.isInteger(gid)) throw new Error('no such group');
    fs.chownSync(SOCKET, process.getuid() === 0 ? 0 : process.getuid(), gid);
    fs.chmodSync(SOCKET, 0o660);
  } catch (err) {
    log(`Can't hand the socket to group "${GROUP}": ${err.message} — refusing to run with a wrong owner`);
    process.exit(1);
  }
  log(`Behemoth ops helper listening on ${SOCKET} (group ${GROUP})`);
});

for (const sig of ['SIGTERM', 'SIGINT']) process.on(sig, () => server.close(() => process.exit(0)));
