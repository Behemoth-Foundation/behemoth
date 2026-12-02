/**
 * =============================================================================
 * config/env.js — Behemoth settings, read ONCE from server/.env
 * =============================================================================
 * Everything Behemoth needs comes from its OWN .env (see .env.example for
 * what each value means). It never reads a managed site's .env to start:
 * Behemoth must keep working when a site's settings are broken, because
 * fixing them is Behemoth's job.
 *
 * In production Behemoth refuses to start with unsafe values (placeholder
 * session secret, no 2FA key, no allowed browser origin) instead of running
 * half-safe.
 * =============================================================================
 */

const path = require('node:path');

const fs = require('node:fs');

// Where Behemoth's .env lives:
//   - development: server/.env (the default)
//   - production (deploy.sh): BEHEMOTH_ENV_FILE=/var/lib/behemoth/behemoth.env,
//     set by the systemd unit — outside the (root-owned, read-only) release
//     folder, so the Env Manager can write it and releases can be swapped.
//   - the Env Manager's start-up check of a NEW .env runs this file in a
//     throw-away child process with BEHEMOTH_ENV_FILE pointed at a temp copy.
// quiet:true — dotenv 17+ prints a banner otherwise.
const SERVER_DIR = path.join(__dirname, '..', '..');
const ENV_FILE = path.resolve(process.env.BEHEMOTH_ENV_FILE || path.join(SERVER_DIR, '.env'));
require('dotenv').config({ path: ENV_FILE, quiet: true });

/** Integer env value with a default (and a floor so 0 / garbage can't break things). */
function int(name, fallback, min = 0) {
  const n = Number.parseInt(process.env[name], 10);
  return Number.isFinite(n) && n >= min ? n : fallback;
}

/** Comma-separated list → trimmed, non-empty array. */
function list(name, { lower = false } = {}) {
  return String(process.env[name] || '')
    .split(',')
    .map((s) => (lower ? s.trim().toLowerCase() : s.trim()))
    .filter(Boolean);
}

const nodeEnv = process.env.NODE_ENV || 'development';
const isProduction = nodeEnv === 'production';

const config = {
  nodeEnv,
  isProduction,
  // The .env file this process was started from (the Env Manager edits it).
  envFile: ENV_FILE,
  // Running in a container (Docker…)? Host-level apps (system services,
  // Ubuntu updates, reboot, the server firewall) are hidden then — they'd act
  // on the container, not the server. BEHEMOTH_CONTAINER=true forces it.
  container: process.env.BEHEMOTH_CONTAINER === 'true' || fs.existsSync('/.dockerenv') || fs.existsSync('/run/.containerenv'),
  // 5055, not 5060: 5060/5061 are SIP ports that browsers and Node's fetch
  // refuse to connect to ("bad port").
  port: int('BEHEMOTH_PORT', 5055, 1),
  // Loopback only: Behemoth is never reachable without a proxy (nginx /
  // Caddy) in front. The ONE exception is a container, where the proxy is a
  // different container on Docker's private network: BEHEMOTH_LISTEN_HOST
  // (e.g. 0.0.0.0) is honoured there and ignored everywhere else.
  host: '127.0.0.1',
  trustProxy: int('TRUST_PROXY', 0),
  origins: list('BEHEMOTH_ORIGIN'),
  // OpenClaw (Phase 20, ai/openclaw.js) is served on its OWN origin, so its
  // web UI (third-party code) can't use Behemoth's session: Behemoth listens
  // on a second loopback port for it (BEHEMOTH_OPENCLAW_PORT, default 5056);
  // nginx serves that on BEHEMOTH_OPENCLAW_PUBLIC_PORT (8444 — not 8443: the
  // install's setup page uses that) with the same certificate. Without a proxy (development) the browser uses the listen
  // port itself.
  openclaw: {
    port: int('BEHEMOTH_OPENCLAW_PORT', 5056, 1),
    publicPort: int('BEHEMOTH_OPENCLAW_PUBLIC_PORT', isProduction ? 8444 : int('BEHEMOTH_OPENCLAW_PORT', 5056, 1), 1),
  },
  // Hermes Agent (Phase 20d, ai/hermes.js): the same, on its own ports.
  hermes: {
    port: int('BEHEMOTH_HERMES_PORT', 5057, 1),
    publicPort: int('BEHEMOTH_HERMES_PUBLIC_PORT', isProduction ? 8445 : int('BEHEMOTH_HERMES_PORT', 5057, 1), 1),
  },
  serveClient: process.env.SERVE_CLIENT === 'true',
  clientDist: path.join(SERVER_DIR, '..', 'client', 'dist'),

  // LOCAL DEVELOPMENT ONLY. true =
  //   - no 6-digit 2FA code at sign-in, even for accounts that have 2FA on
  //   - accounts WITHOUT 2FA or a secure password may sign in anyway
  //   - risky actions don't ask for a step-up code
  // Refused (Behemoth won't start) when NODE_ENV=production.
  // DEV_SKIP_LOGIN implies no 2FA prompts too (there is no sign-in to ask at).
  devSkipSecurityPrompts: process.env.DEV_SKIP_SECURITY_PROMPTS === 'true' || process.env.DEV_SKIP_LOGIN === 'true',
  // Local testing only: no sign-in page at all — every visitor is signed in
  // as DEV_LOGIN_AS (a username), or else the oldest active admin
  // (middleware/auth.js devSignIn). Refused in production, like the above.
  devSkipLogin: process.env.DEV_SKIP_LOGIN === 'true',
  devLoginAs: String(process.env.DEV_LOGIN_AS || '').trim(),

  session: {
    secret: process.env.BEHEMOTH_SESSION_SECRET || '',
    cookieName: 'bhm.sid',
    idleMinutes: int('BEHEMOTH_IDLE_MINUTES', 30, 5),
    stepUpMinutes: int('BEHEMOTH_STEP_UP_MINUTES', 5, 1),
  },

  mongoUri: process.env.BEHEMOTH_MONGODB_URI || '',
  // true = allow a REMOTE database without TLS (not recommended — passwords,
  // 2FA secrets and session data would cross the network unencrypted).
  mongoAllowInsecure: process.env.BEHEMOTH_MONGODB_ALLOW_INSECURE === 'true',

  // 2FA secrets are sealed with a key derived from this (utils/secretBox.js) and stored
  // in Behemoth's own database (the one picked at install time).
  twoFactor: {
    encryptionKey: (process.env.BEHEMOTH_2FA_KEY || '').trim(),
  },

  // Behemoth's own install folder (the repo / release root: client/, server/,
  // files-helper/, ops-helper/). Used by the Deploy center (git status of
  // Behemoth itself), the Files app's shortcuts and the vuln scan's lockfiles.
  installRoot: path.resolve(process.env.BEHEMOTH_ROOT || path.join(SERVER_DIR, '..')),
  // The git checkout Behemoth is deployed FROM (deploy.sh copies it into a
  // release folder). The Deploy center reads its git status, the Changes app
  // its reflog. Development: the same folder as installRoot.
  sourceRoot: path.resolve(process.env.BEHEMOTH_SOURCE_DIR || process.env.BEHEMOTH_ROOT || path.join(SERVER_DIR, '..')),

  // How Behemoth restarts ITSELF after its own .env is saved
  // (services/envWatchdog.js):
  //   systemd  the watchdog ends the main process; systemd (Restart=always)
  //            starts it again — install.sh / deploy.sh setups
  //   pm2      pm2 reload
  //   watch    local development: nodemon restarts it by itself
  //   none     save only
  // Default: systemd when systemd started us (it sets INVOCATION_ID), pm2 in
  // other production setups, watch in development.
  // Restarting MANAGED SITES is not done here — that's the agent's job (later).
  selfRestart: {
    mode: ['systemd', 'pm2', 'watch', 'none'].includes(process.env.BEHEMOTH_RESTART_MODE)
      ? process.env.BEHEMOTH_RESTART_MODE
      : process.env.INVOCATION_ID
        ? 'systemd'
        : isProduction
          ? 'pm2'
          : 'watch',
    // The systemd unit (systemd mode) — its main PID is read with
    // `systemctl show -p MainPID` (no root needed).
    systemdUnit: (process.env.BEHEMOTH_SYSTEMD_UNIT || 'behemoth').replace(/[^\w@.-]/g, ''),
    pm2Bin: process.env.BEHEMOTH_PM2_BIN || 'pm2',
    // How long the new process gets to come up before the old .env is put back.
    timeoutSec: int('BEHEMOTH_RESTART_TIMEOUT_SEC', 60, 10),
  },
  // Services window (services/services.js): the system services shown, and
  // Behemoth's own PM2 app name (it can restart itself but never stop).
  // deploy.sh writes the sudoers rules for exactly these units.
  systemdUnits: list('BEHEMOTH_SYSTEMD_UNITS').length
    ? list('BEHEMOTH_SYSTEMD_UNITS').filter((u) => /^[a-zA-Z0-9@._-]+$/.test(u))
    : ['nginx', 'ssh', 'cron'],
  pm2SelfApp: process.env.BEHEMOTH_PM2_APP || 'behemoth',
  // Overview → metrics history (services/metricsHistory.js): one averaged
  // point per minute in MongoDB "systemMetrics", deleted after N days.
  metrics: {
    historyDays: int('METRICS_HISTORY_DAYS', 90, 1),
  },
  // Cloudflare Access token check (middleware/cfAccess.js). Both set = on.
  cfAccess: {
    teamDomain: String(process.env.BEHEMOTH_CF_ACCESS_TEAM_DOMAIN || '').trim().replace(/^https?:\/\//, '').replace(/\/$/, ''),
    aud: String(process.env.BEHEMOTH_CF_ACCESS_AUD || '').trim(),
    certsUrl: process.env.BEHEMOTH_CF_ACCESS_CERTS_URL || '', // tests only
  },
  // Files app (services/files.js). socket = the root file helper (installed by deploy.sh);
  // empty / missing → Behemoth reads and writes as its own user.
  files: {
    // || not ??: the example .env has an empty value, which must still mean
    // "the default" in production.
    socket: process.env.BEHEMOTH_FILES_SOCKET || (isProduction ? '/run/behemoth/files.sock' : ''),
    uploadMaxMb: int('BEHEMOTH_UPLOAD_MAX_MB', 100, 1), // Cloudflare Free / Pro refuse request bodies over 100 MB
    // Recycle Bin when there's no helper (the helper keeps its own, root-only).
    localTrashDir: path.resolve(SERVER_DIR, process.env.BEHEMOTH_LOCAL_TRASH_DIR || 'data/trash'),
  },
  // Copies of a .env taken before every change (restore / roll back).
  envBackupDir: path.resolve(SERVER_DIR, process.env.BEHEMOTH_ENV_BACKUP_DIR || 'data/env-backups'),
  envBackupKeep: int('BEHEMOTH_ENV_BACKUP_KEEP', 50, 5),
  auditFile: path.resolve(SERVER_DIR, process.env.BEHEMOTH_AUDIT_FILE || 'logs/behemoth-audit.json'),
  // SOC (src/soc/): collector, detection rules, alerts, incidents, blocks.
  soc: {
    enabled: process.env.SOC_ENABLED !== 'false',
    pollSeconds: int('SOC_POLL_SECONDS', 10, 5),
    retentionDays: int('SOC_EVENT_RETENTION_DAYS', 30, 1),
    // Never blocked + never alerted on as "attackers" (the office, your home…).
    trustedIps: list('SOC_TRUSTED_IPS'),
    autoBlock: process.env.SOC_AUTO_BLOCK !== 'false',
    autoBlockHours: int('SOC_AUTO_BLOCK_HOURS', 24, 1),
    autoBlockMaxPerHour: int('SOC_AUTO_BLOCK_MAX_PER_HOUR', 50, 1),
    ufwHelper: process.env.SOC_UFW_HELPER || '/usr/local/sbin/behemoth-fw',
    // App security logs (JSON lines, one event per line) the SOC reads, e.g.
    // a site's security log. Comma-separated paths; empty = none. (Until the
    // Sites app + agent take this over.)
    appSecurityLogs: list('SOC_APP_SECURITY_LOGS'),
    cloudflareConf: process.env.SOC_CLOUDFLARE_REALIP_CONF || '/etc/nginx/conf.d/cloudflare-realip.conf',
    // Syslog listener (soc/syslog.js): other servers / firewalls send their
    // logs (RFC 5424 / 3164, CEF, pfSense filterlog). Empty port = off. Only
    // senders listed in SOC → Log sources are accepted.
    syslog: {
      host: process.env.SOC_SYSLOG_HOST || '::',
      tlsPort: Number(process.env.SOC_SYSLOG_TLS_PORT) || 0, // RFC 5425 (TLS), e.g. 6514
      udpPort: Number(process.env.SOC_SYSLOG_UDP_PORT) || 0, // plain UDP, e.g. 5514 — private links only
      certFile: process.env.SOC_SYSLOG_TLS_CERT || '',
      keyFile: process.env.SOC_SYSLOG_TLS_KEY || '',
      dir: path.resolve(SERVER_DIR, 'data/syslog-tls'), // a self-made certificate when none is given
    },
  },
  // AbuseIPDB (soc/abuseipdb.js): IP reputation look-ups + reporting attackers.
  // No key = the IP panel says "not set up" and nothing is sent anywhere.
  abuseIpDb: {
    apiKey: String(process.env.ABUSEIPDB_API_KEY || '').trim(),
    // A look-up younger than this is reused (saves the 1,000/day quota).
    cacheHours: int('ABUSEIPDB_CACHE_HOURS', 24, 1),
    // Only reports from the last N days count towards the score (AbuseIPDB: 1-365).
    maxAgeDays: Math.min(int('ABUSEIPDB_MAX_AGE_DAYS', 90, 1), 365),
  },
  // Deploy center + Jobs apps (services/ops.js). socket = the root ops helper
  // (deploy.sh installs it); empty on a dev machine → read-only views only.
  ops: {
    socket: process.env.BEHEMOTH_OPS_SOCKET || (isProduction ? '/run/behemoth-ops/ops.sock' : ''),
    // The branch deploys follow (deploy.sh pulls it; roll-backs pin an older commit).
    branch: (process.env.DEPLOY_BRANCH || 'main').replace(/[^\w./-]/g, ''),
  },
  // Self-updates (services/updates.js): signed GitHub releases.
  updates: {
    repo: String(process.env.BEHEMOTH_UPDATE_REPO || '').trim().replace(/^https:\/\/github\.com\//, '').replace(/\.git$/, ''),
    token: String(process.env.BEHEMOTH_UPDATE_TOKEN || '').trim(),
    prereleases: process.env.BEHEMOTH_UPDATE_PRERELEASES === 'true',
  },
  // Database explorer (src/dbx/): the Database app — read-only, admins only.
  dbx: {
    // Its OWN read-only database user (role "read" + "clusterMonitor").
    // Empty = Behemoth's normal connection (the app still only reads).
    uri: String(process.env.DBX_MONGODB_URI || '').trim(),
    // Every query is stopped after this long.
    maxTimeMs: int('DBX_MAX_TIME_MS', 5000, 500),
  },
  // Uptime & SSL monitor (src/uptime/): the Uptime app.
  uptime: {
    enabled: process.env.UPTIME_ENABLED !== 'false',
    // Monitors created on the very first start (later: edit them in the app).
    // Empty = VULN_SCAN_URLS + the first site's /api/health.
    defaultUrls: list('UPTIME_DEFAULT_URLS'),
    failThreshold: int('UPTIME_FAIL_THRESHOLD', 2, 1),
    certWarnDays: int('UPTIME_CERT_WARN_DAYS', 21, 1),
    domainWarnDays: int('UPTIME_DOMAIN_WARN_DAYS', 30, 1),
  },
  // Vulnerability scanner (soc/vuln/): Security → Vuln Scan.
  vuln: {
    // Automatic scan every N hours (0 = only "Scan now").
    everyHours: int('VULN_SCAN_EVERY_HOURS', 24, 0),
    // npm lockfiles to check: relative to BEHEMOTH_ROOT, or absolute paths
    // (e.g. a managed site's lockfile).
    lockfiles: list('VULN_SCAN_LOCKFILES').length
      ? list('VULN_SCAN_LOCKFILES')
      : ['server/package-lock.json', 'client/package-lock.json'],
    // Websites to check (certificate, TLS, headers). Empty = that part is skipped.
    urls: list('VULN_SCAN_URLS'),
    // Extra ports that are MEANT to be open (e.g. 5070/udp,10000-20000/udp).
    expectedPorts: list('VULN_SCAN_EXPECTED_PORTS'),
    // Tests only: point at a fake OSV / Node release list.
    osvUrl: (process.env.VULN_OSV_URL || 'https://api.osv.dev').replace(/\/$/, ''),
    nodeIndexUrl: process.env.VULN_NODE_INDEX_URL || 'https://nodejs.org/dist/index.json',
  },
};


if (config.container && process.env.BEHEMOTH_LISTEN_HOST) config.host = String(process.env.BEHEMOTH_LISTEN_HOST).trim();

// -----------------------------------------------------------------------------
// Start-up checks. Collected first so one run shows every problem at once.
// -----------------------------------------------------------------------------
const problems = [];
if (!config.mongoUri) problems.push('BEHEMOTH_MONGODB_URI is empty');
else if (isProduction && !config.mongoAllowInsecure && require('../utils/mongoUri').insecureRemote(config.mongoUri)) {
  problems.push('BEHEMOTH_MONGODB_URI points at a REMOTE database without TLS — use mongodb+srv://… or add tls=true (or set BEHEMOTH_MONGODB_ALLOW_INSECURE=true if the link is private, e.g. a VPN)');
}
if (!config.session.secret || config.session.secret.startsWith('CHANGE_ME') || config.session.secret.length < 32) {
  if (isProduction) problems.push('BEHEMOTH_SESSION_SECRET is missing/placeholder — generate one: openssl rand -hex 64');
  else config.session.secret = config.session.secret || 'dev-only-behemoth-session-secret-not-for-production';
}
if (config.twoFactor.encryptionKey && !/^[0-9a-fA-F]{64}$/.test(config.twoFactor.encryptionKey)) {
  problems.push('BEHEMOTH_2FA_KEY must be 64 hex characters — generate one: openssl rand -hex 32');
}
if (isProduction && config.devSkipLogin) {
  problems.push('DEV_SKIP_LOGIN=true is not allowed when NODE_ENV=production (it lets anyone in without signing in)');
}
if (isProduction && config.devSkipSecurityPrompts) {
  problems.push('DEV_SKIP_SECURITY_PROMPTS=true is not allowed when NODE_ENV=production (it skips 2FA)');
}
if (isProduction) {
  if (!config.twoFactor.encryptionKey) problems.push('BEHEMOTH_2FA_KEY is required in production — generate one: openssl rand -hex 32');
  if (config.origins.length === 0) problems.push('BEHEMOTH_ORIGIN is empty — the browser would be refused');
}
if (problems.length) {
  // eslint-disable-next-line no-console
  console.error(`Behemoth can't start — fix server/.env:\n  - ${problems.join('\n  - ')}`);
  process.exit(1);
}

module.exports = config;
