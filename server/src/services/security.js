/**
 * =============================================================================
 * services/security.js — What the Security window shows
 * =============================================================================
 *   firewall()   UFW status + rules: `sudo -n /usr/sbin/ufw status verbose`
 *                (root-only command; deploy.sh's sudoers file allows exactly
 *                this read-only command — never a change)
 *   updates()    pending package updates: `apt list --upgradable` (no root
 *                needed), split into security and other updates, and whether
 *                a reboot is pending (/var/run/reboot-required)
 *   ssh()        SSH sign-ins over the last 24 h from the system journal
 *                (the "adm" group can read it): failed attempts grouped by
 *                IP (attempts, user names tried, last try) and successful
 *                sign-ins (who, from where, key or password)
 *   blocked()    the app block list (MongoDB "blockedips" — soc/response.js
 *                writes it; apps enforce it) — read-only here
 *   protection() how Behemoth itself is protected (for the summary card)
 * Each part answers { available: false, reason } instead of failing when it
 * can't run here (a Mac in local development, no sudoers rule yet…), so one
 * missing piece never blanks the whole window.
 * =============================================================================
 */

const fs = require('node:fs');
const { execFile } = require('node:child_process');
const config = require('../config/env');
const db = require('../config/db');
const cfAccess = require('../middleware/cfAccess');

const isLinux = process.platform === 'linux';
const off = (reason) => ({ available: false, reason });

function run(cmd, args, timeout = 20_000) {
  return new Promise((resolve) => {
    execFile(cmd, args, { timeout, maxBuffer: 16 * 1024 * 1024, env: { PATH: process.env.PATH, HOME: process.env.HOME, LANG: 'C' } }, (err, stdout, stderr) =>
      resolve({ ok: !err, stdout: String(stdout || ''), stderr: String(stderr || err?.message || '') }),
    );
  });
}

// -----------------------------------------------------------------------------
// Firewall (UFW)
// -----------------------------------------------------------------------------
async function firewall() {
  if (!isLinux) return off('UFW is a Linux feature.');
  const r = await run('sudo', ['-n', '/usr/sbin/ufw', 'status', 'verbose']);
  if (!r.ok) {
    return off(/password is required|not allowed/i.test(r.stderr) ? "Not allowed to read the firewall yet — redeploy (deploy.sh adds the read-only 'ufw status' rule)." : `ufw failed: ${r.stderr.trim().slice(0, 200)}`);
  }
  const text = r.stdout;
  const status = (text.match(/^Status:\s*(\w+)/m) || [])[1] || 'unknown';
  const defaults = (text.match(/^Default:\s*(.+)$/m) || [])[1] || '';
  // Rule rows come after the "To  Action  From" header and its dashes.
  const rules = [];
  const lines = text.split('\n');
  const start = lines.findIndex((l) => /^--/.test(l.trim()));
  for (const line of start >= 0 ? lines.slice(start + 1) : []) {
    if (!line.trim()) continue;
    // Columns are separated by 2+ spaces: To | Action | From [| # comment]
    // (UFW pads before the "#", so the comment is usually its own column).
    const [to, action, from = '', ...rest] = line.trim().split(/\s{2,}/);
    const [fromOnly, inlineComment] = from.split(/\s+#\s*/);
    const comment = (inlineComment || rest.join(' ')).replace(/^#\s*/, '');
    rules.push({ to, action, from: fromOnly, comment });
  }
  return { available: true, status, defaults, rules };
}

// -----------------------------------------------------------------------------
// Package updates
// -----------------------------------------------------------------------------
async function updates() {
  if (!isLinux) return off('Package updates are a Linux feature.');
  const r = await run('apt', ['list', '--upgradable'], 60_000);
  if (!r.ok && !r.stdout) return off(`apt failed: ${r.stderr.trim().slice(0, 200)}`);
  const pkgs = [];
  for (const line of r.stdout.split('\n')) {
    // "openssl/noble-updates,noble-security 3.0.13-0ubuntu3.5 amd64 [upgradable from: 3.0.13-0ubuntu3.4]"
    const m = line.match(/^([^/\s]+)\/(\S+)\s+(\S+)\s+\S+\s+\[upgradable from:\s*([^\]]+)\]/);
    if (m) pkgs.push({ name: m[1], to: m[3], from: m[4], security: /-security/.test(m[2]) });
  }
  let reboot = null;
  try {
    fs.accessSync('/var/run/reboot-required');
    let because = [];
    try {
      because = fs.readFileSync('/var/run/reboot-required.pkgs', 'utf8').split('\n').filter(Boolean);
    } catch {
      /* no list */
    }
    reboot = { required: true, packages: [...new Set(because)] };
  } catch {
    reboot = { required: false, packages: [] };
  }
  // When apt last refreshed its package lists (stale lists = stale answer).
  let listsUpdatedAt = null;
  try {
    listsUpdatedAt = fs.statSync('/var/lib/apt/periodic/update-success-stamp').mtimeMs;
  } catch {
    try {
      listsUpdatedAt = fs.statSync('/var/lib/apt/lists').mtimeMs;
    } catch {
      /* unknown */
    }
  }
  return { available: true, packages: pkgs, security: pkgs.filter((p) => p.security).length, reboot, listsUpdatedAt };
}

// -----------------------------------------------------------------------------
// SSH sign-ins (last 24 h, system journal)
// -----------------------------------------------------------------------------
async function ssh() {
  if (!isLinux) return off('SSH sign-ins come from the Linux system journal.');
  const r = await run('journalctl', ['-u', 'ssh', '-u', 'sshd', '--since', '24 hours ago', '-o', 'json', '--no-pager'], 30_000);
  if (!r.ok && !r.stdout) return off(/permission|not seeing/i.test(r.stderr) ? 'No permission to read the journal yet — redeploy (deploy.sh adds the Behemoth user to the "adm" group).' : `journalctl failed: ${r.stderr.trim().slice(0, 200)}`);
  const failedByIp = new Map();
  const accepted = [];
  let totalFailed = 0;
  for (const line of r.stdout.split('\n')) {
    if (!line) continue;
    let e;
    try {
      e = JSON.parse(line);
    } catch {
      continue;
    }
    let msg = e.MESSAGE;
    if (Array.isArray(msg)) msg = Buffer.from(msg).toString('utf8');
    msg = String(msg || '');
    const t = Math.round(Number(e.__REALTIME_TIMESTAMP) / 1000);
    // "Failed password for invalid user admin from 1.2.3.4 port 5555 ssh2"
    // "Invalid user oracle from 1.2.3.4 port 5555"
    // "Connection closed by authenticating user root 1.2.3.4 port 5555 [preauth]"
    let m = msg.match(/^(?:Failed \S+ for (?:invalid user )?(\S+)|Invalid user (\S*)) from (\S+)/);
    if (m) {
      const ip = m[3];
      const user = m[1] || m[2] || '?';
      const f = failedByIp.get(ip) || { ip, attempts: 0, users: new Set(), last: 0 };
      f.attempts += 1;
      f.users.add(user);
      f.last = Math.max(f.last, t);
      failedByIp.set(ip, f);
      totalFailed += 1;
      continue;
    }
    // "Accepted publickey for deploy from 1.2.3.4 port 5555 ssh2: ED25519 SHA256:…"
    m = msg.match(/^Accepted (\S+) for (\S+) from (\S+)/);
    if (m) accepted.push({ t, method: m[1], user: m[2], ip: m[3] });
  }
  const failed = [...failedByIp.values()]
    .map((f) => ({ ...f, users: [...f.users].slice(0, 12), usersTried: f.users.size }))
    .sort((a, b) => b.attempts - a.attempts)
    .slice(0, 100);
  return { available: true, totalFailed, failedIps: failedByIp.size, failed, accepted: accepted.slice(-50).reverse() };
}

// -----------------------------------------------------------------------------
// The app block list
// -----------------------------------------------------------------------------
async function blocked() {
  try {
    const now = new Date();
    const rows = await db
      .getClient()
      .db()
      .collection('blockedips')
      .find({ $or: [{ expiresAt: { $exists: false } }, { expiresAt: null }, { expiresAt: { $gt: now } }] })
      .sort({ createdAt: -1 })
      .limit(500)
      .toArray();
    return {
      available: true,
      items: rows.map((b) => ({ ip: b.ip, reason: b.reason || '', by: b.auto ? 'auto (scanner)' : b.createdBy || '', since: b.createdAt || null, expiresAt: b.expiresAt || null, hits: b.hits || 0, lastHitAt: b.lastHitAt || null })),
    };
  } catch (err) {
    return off(`Couldn't read the app block list: ${err.message}`);
  }
}

// -----------------------------------------------------------------------------
// How Behemoth itself is protected
// -----------------------------------------------------------------------------
async function protection() {
  // Active accounts (the Users app) — who can sign in at all.
  const accounts = await db.getClient().db().collection('consoleUsers').countDocuments({ active: { $ne: false } }).catch(() => null);
  return {
    cloudflareAccess: cfAccess.status(),
    accounts,
    devSkipSecurityPrompts: config.devSkipSecurityPrompts,
    idleMinutes: config.session.idleMinutes,
    stepUpMinutes: config.session.stepUpMinutes,
    production: config.isProduction,
  };
}

async function summary() {
  const [fw, up, sshInfo, bl, pr] = await Promise.all([firewall(), updates(), ssh(), blocked(), protection()]);
  return { now: Date.now(), protection: pr, firewall: fw, updates: up, ssh: sshInfo, blocked: bl };
}

module.exports = { summary, firewall, updates, ssh, blocked, protection };
