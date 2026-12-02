/**
 * =============================================================================
 * soc/checks.js — Scheduled server checks (every 5 minutes)
 * =============================================================================
 * Each check compares the server NOW with a saved baseline (socState) and
 * turns a difference into an event for the rules (soc/rules.js):
 *
 *   firewall   the UFW rules (sudo ufw status verbose, read-only) minus the
 *              SOC's own "Behemoth SOC block" rules → host.firewall.changed with
 *              the added / removed rules
 *   integrity  SHA-256 of the files attackers change to stay in:
 *                SSH authorized_keys (root + every /home user), /etc/passwd,
 *                /etc/group, /etc/sudoers + sudoers.d, sshd_config (+ .d),
 *                /etc/crontab, cron.d, user crontabs, /etc/ld.so.preload,
 *                systemd units in /etc/systemd/system
 *              read through the root file helper (services/files.js — it
 *              never reads private keys or password hashes). A change →
 *              host.integrity.changed, with WHAT changed for the two that
 *              matter most: new SSH keys (type + comment) and new accounts
 *              that can log in.
 *   updates    hourly: security updates waiting longer than the host.posture
 *              rule's "days" → host.updates.security_pending; a reboot
 *              needed → host.reboot_required (each at most once a day)
 *
 * The first run on a server only records the baseline (no alerts). After a
 * legitimate change (a deploy, adding a key on purpose) the alert is
 * expected — acknowledge it; the baseline has already moved on.
 * =============================================================================
 */

const crypto = require('node:crypto');
const security = require('../services/security');
const files = require('../services/files');
const store = require('./store');
const normalize = require('./normalize');
const engine = require('./engine');
const log = require('../utils/logger')('soc');

const EVERY_MS = 5 * 60 * 1000;
const UPDATES_EVERY_MS = 60 * 60 * 1000;
const DAY_MS = 24 * 60 * 60 * 1000;
const SOC_COMMENT = 'Behemoth SOC block';
const sha = (s) => crypto.createHash('sha256').update(s).digest('hex');
const USER = 'soc';

const lastRun = {};
const results = {}; // for the dashboard: { firewall: { at, ok, note }, … }

// -----------------------------------------------------------------------------
// Firewall rules
// -----------------------------------------------------------------------------
async function checkFirewall() {
  const fw = await security.firewall();
  if (!fw.available) {
    results.firewall = { at: Date.now(), ok: false, note: fw.reason };
    return [];
  }
  const now = [...new Set(fw.rules.filter((r) => !String(r.comment || '').includes(SOC_COMMENT)).map((r) => `${r.to} ${r.action} ${r.from}${r.comment ? ` # ${r.comment}` : ''}`))].sort();
  now.unshift(`status ${fw.status}`);
  const before = await store.getState('baseline:firewall');
  await store.setState('baseline:firewall', now);
  results.firewall = { at: Date.now(), ok: true, note: `${now.length - 1} rules watched` };
  if (!before) return [];
  const added = now.filter((r) => !before.includes(r));
  const removed = before.filter((r) => !now.includes(r));
  if (!added.length && !removed.length) return [];
  const disabled = removed.includes('status active');
  return [
    normalize.make({
      source: 'host',
      type: 'host.firewall.changed',
      severity: disabled ? 'critical' : 'high',
      message: disabled ? 'The firewall (UFW) was switched OFF' : `Firewall rules changed: ${added.length} added, ${removed.length} removed${added[0] ? ` (e.g. + ${added[0]})` : removed[0] ? ` (e.g. − ${removed[0]})` : ''}`,
      fields: { added, removed },
    }),
  ];
}

// -----------------------------------------------------------------------------
// File integrity
// -----------------------------------------------------------------------------
/** Files in a folder (names only; missing folder = none). */
async function filesIn(dir, filter = () => true) {
  try {
    const r = await files.list(dir, USER);
    return r.entries.filter((e) => e.type === 'file' && filter(e.name)).map((e) => e.path);
  } catch {
    return [];
  }
}

async function watchedPaths() {
  const homes = [];
  try {
    const r = await files.list('/home', USER);
    for (const e of r.entries) if (e.type === 'dir') homes.push(`${e.path}/.ssh/authorized_keys`);
  } catch {
    /* no /home here */
  }
  return [
    '/root/.ssh/authorized_keys',
    ...homes,
    '/etc/passwd',
    '/etc/group',
    '/etc/sudoers',
    ...(await filesIn('/etc/sudoers.d')),
    '/etc/ssh/sshd_config',
    ...(await filesIn('/etc/ssh/sshd_config.d')),
    '/etc/crontab',
    ...(await filesIn('/etc/cron.d')),
    ...(await filesIn('/var/spool/cron/crontabs')),
    '/etc/ld.so.preload',
    ...(await filesIn('/etc/systemd/system', (n) => /\.(service|timer|socket)$/.test(n))),
  ];
}

/** Public, useful summary of a file (what changed, in words). */
function summarise(p, text) {
  if (p.endsWith('/authorized_keys')) {
    // "ssh-ed25519 AAAA… comment" → "ssh-ed25519 comment" (+ key hash, never the key)
    return text
      .split('\n')
      .map((l) => l.trim())
      .filter((l) => l && !l.startsWith('#'))
      .map((l) => {
        const parts = l.split(/\s+/);
        const i = parts.findIndex((x) => /^(ssh-|ecdsa-|sk-)/.test(x));
        return i >= 0 ? `${parts[i]} ${parts.slice(i + 2).join(' ') || '(no comment)'} [${sha(parts[i + 1] || '').slice(0, 12)}]` : '(unreadable line)';
      });
  }
  if (p === '/etc/passwd') {
    // Accounts that can log in (a real shell).
    return text
      .split('\n')
      .map((l) => l.split(':'))
      .filter((f) => f.length >= 7 && !/(nologin|false|sync)$/.test(f[6]))
      .map((f) => `${f[0]} (uid ${f[2]}, ${f[6]})`);
  }
  if (p === '/etc/group') {
    // Members of the groups that matter (sudo / admin / adm / root).
    return text
      .split('\n')
      .map((l) => l.split(':'))
      .filter((f) => f.length >= 4 && ['sudo', 'admin', 'adm', 'root', 'wheel'].includes(f[0]))
      .map((f) => `${f[0]}: ${f[3] || '(none)'}`);
  }
  return null;
}

function severityFor(p, change) {
  if (p.endsWith('/authorized_keys') || p.startsWith('/etc/sudoers') || p === '/etc/ld.so.preload') return change === 'removed' ? 'high' : 'critical';
  if (p === '/etc/passwd' || p === '/etc/group' || p.startsWith('/etc/ssh/')) return 'high';
  if (p.startsWith('/etc/systemd/')) return 'medium';
  return 'high'; // cron
}

async function checkIntegrity() {
  const paths = await watchedPaths();
  const now = {};
  let unreadable = 0;
  for (const p of paths) {
    try {
      const r = await files.readText(p, USER);
      now[p] = { hash: sha(r.text), size: r.size, summary: summarise(p, r.text) };
    } catch (err) {
      if (err.status === 404 || /ENOENT|doesn't exist|not found/i.test(err.message)) continue; // file not there (fine)
      unreadable += 1;
    }
  }
  const before = await store.getState('baseline:integrity');
  await store.setState('baseline:integrity', now);
  results.integrity = { at: Date.now(), ok: true, note: `${Object.keys(now).length} files watched${unreadable ? `, ${unreadable} unreadable (no root file helper here?)` : ''}` };
  if (!before) return [];

  const events = [];
  for (const p of new Set([...Object.keys(before), ...Object.keys(now)])) {
    const a = before[p];
    const b = now[p];
    if (a && b && a.hash === b.hash) continue;
    const change = !a ? 'added' : !b ? 'removed' : 'modified';
    let detail = '';
    const fields = { path: p, change };
    if (a?.summary && b?.summary) {
      fields.added = b.summary.filter((x) => !a.summary.includes(x));
      fields.removed = a.summary.filter((x) => !b.summary.includes(x));
      if (p.endsWith('/authorized_keys') && fields.added.length) detail = ` — NEW SSH key: ${fields.added[0]}`;
      else if (p === '/etc/passwd' && fields.added.length) detail = ` — NEW login account: ${fields.added[0]}`;
      else if (p === '/etc/group' && fields.added.length) detail = ` — ${fields.added[0]}`;
    } else if (!a && b?.summary?.length && p.endsWith('/authorized_keys')) {
      fields.added = b.summary;
      detail = ` — key: ${b.summary[0]}`;
    }
    let severity = severityFor(p, change);
    // A passwd edit that adds no login account (e.g. a service user) is less urgent.
    if (p === '/etc/passwd' && change === 'modified' && !fields.added?.length) severity = 'medium';
    if (p === '/etc/passwd' && fields.added?.length) severity = 'critical';
    events.push(normalize.make({ source: 'host', type: 'host.integrity.changed', severity, message: `${p} was ${change}${detail}`, fields }));
  }
  return events;
}

// -----------------------------------------------------------------------------
// Updates + reboot (hourly)
// -----------------------------------------------------------------------------
async function onceADay(type, make) {
  const last = await store.getState(`posture:last:${type}`, 0);
  if (Date.now() - last < DAY_MS) return [];
  await store.setState(`posture:last:${type}`, Date.now());
  return [make()];
}

async function checkUpdates() {
  const up = await security.updates();
  if (!up.available) {
    results.updates = { at: Date.now(), ok: false, note: up.reason };
    return [];
  }
  const firstSeen = (await store.getState('posture:security-packages', {})) || {};
  const nowSeen = {};
  for (const p of up.packages.filter((x) => x.security)) nowSeen[p.name] = firstSeen[p.name] || Date.now();
  await store.setState('posture:security-packages', nowSeen);
  results.updates = { at: Date.now(), ok: true, note: `${up.security} security update(s) pending${up.reboot?.required ? ', reboot needed' : ''}` };

  const days = engine.settings('host.posture').params.days;
  const old = Object.entries(nowSeen).filter(([, t]) => Date.now() - t > days * DAY_MS);
  const events = [];
  if (old.length) {
    events.push(
      ...(await onceADay('updates', () =>
        normalize.make({ source: 'host', type: 'host.updates.security_pending', severity: 'low', message: `${old.length} security update${old.length === 1 ? '' : 's'} waiting more than ${days} days (${old.slice(0, 5).map(([n]) => n).join(', ')}${old.length > 5 ? '…' : ''})`, fields: { packages: old.map(([n]) => n) } }),
      )),
    );
  }
  if (up.reboot?.required) {
    events.push(...(await onceADay('reboot', () => normalize.make({ source: 'host', type: 'host.reboot_required', severity: 'low', message: `The server needs a reboot to finish updates${up.reboot.packages.length ? ` (${up.reboot.packages.slice(0, 5).join(', ')})` : ''}`, fields: { packages: up.reboot.packages } }))));
  }
  return events;
}

// -----------------------------------------------------------------------------
// Loop
// -----------------------------------------------------------------------------
async function runAll() {
  const events = [];
  for (const [name, fn, every] of [
    ['firewall', checkFirewall, EVERY_MS],
    ['integrity', checkIntegrity, EVERY_MS],
    ['updates', checkUpdates, UPDATES_EVERY_MS],
  ]) {
    if (Date.now() - (lastRun[name] || 0) < every - 5000) continue;
    lastRun[name] = Date.now();
    try {
      events.push(...(await fn()));
    } catch (err) {
      log.warn(`SOC check "${name}" failed: ${err.message}`);
      results[name] = { at: Date.now(), ok: false, note: err.message };
    }
  }
  if (events.length) await engine.ingest(events);
}

let timer = null;
function start() {
  // First run after 30 s (let the collector's backfill go first).
  setTimeout(() => runAll().catch(() => {}), 30_000).unref();
  timer = setInterval(() => runAll().catch((err) => log.warn(`SOC checks failed: ${err.message}`)), EVERY_MS);
  timer.unref();
}

module.exports = { start, runAll, results: () => results };
