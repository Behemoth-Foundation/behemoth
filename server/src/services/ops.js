/**
 * =============================================================================
 * services/ops.js — Deploy center + Jobs: Behemoth side
 * =============================================================================
 * Reading needs no root and is done right here, as Behemoth's own user:
 *   gitStatus()   Behemoth's own checkout (BEHEMOTH_ROOT): the commit it's on (or that it's
 *                 pinned to an older one after a roll-back), local changes,
 *                 how far behind / ahead of origin/<branch> it is (git fetch,
 *                 at most once a minute), the commits waiting to be deployed,
 *                 and recent commits to roll back to
 *   npmOutdated() `npm outdated --json` in every project folder (cached 6 h —
 *                 it takes a while); updating packages is done in the CODE
 *                 (then deployed), never directly on the server
 *   consoleJobs() Behemoth's own timers (vuln scan, uptime,
 *                 automations on a schedule…) with their last run
 *
 * Doing needs root and goes to the ops helper (console/ops-helper, Unix
 * socket BEHEMOTH_OPS_SOCKET), which checks the "Behemoth server actions" code
 * itself: deploy / roll back, Ubuntu updates, reboot / cancel, run a cron
 * job or timer now. Each action is saved in opsRuns { kind, ref, by, unit,
 * status, startedAt, finishedAt, lines } so its log survives Behemoth
 * restarting in the middle of a deploy (the log itself is in the journal).
 * =============================================================================
 */

const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const { execFile } = require('node:child_process');
const { ObjectId } = require('mongodb');
const config = require('../config/env');
const db = require('../config/db');
const log = require('../utils/logger')('ops');

const httpError = (status, message, code) => Object.assign(new Error(message), { status, code });
const runs = () => db.getClient().db().collection('opsRuns');

function run(cmd, args, { cwd, timeout = 30_000 } = {}) {
  return new Promise((resolve) => {
    execFile(cmd, args, { cwd, timeout, maxBuffer: 16 * 1024 * 1024, env: { PATH: process.env.PATH, HOME: process.env.HOME, LANG: 'C', GIT_TERMINAL_PROMPT: '0' } }, (err, stdout, stderr) =>
      resolve({ ok: !err, code: err?.code ?? 0, stdout: String(stdout || ''), stderr: String(stderr || err?.message || '') }),
    );
  });
}

// -----------------------------------------------------------------------------
// The helper
// -----------------------------------------------------------------------------
const helperUp = () => Boolean(config.ops.socket) && fs.existsSync(config.ops.socket);

function helper(method, route, { json, query, user } = {}) {
  return new Promise((resolve, reject) => {
    if (!helperUp()) return reject(httpError(503, 'Server actions only work on the server (the ops helper isn\'t running here — deploy.sh installs it).', 'OPS_OFF'));
    const qs = query ? `?${new URLSearchParams(Object.entries(query).filter(([, v]) => v != null)).toString()}` : '';
    const req = http.request({ socketPath: config.ops.socket, method, path: `${route}${qs}`, headers: { 'X-Behemoth-User': user || '?', ...(json ? { 'Content-Type': 'application/json' } : {}) }, timeout: 60_000 }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => {
        let body = {};
        try {
          body = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}');
        } catch {
          /* keep {} */
        }
        if (res.statusCode >= 400) return reject(httpError(res.statusCode, body.error || 'Ops helper error.', body.code));
        return resolve(body);
      });
    });
    req.on('timeout', () => req.destroy(httpError(504, 'The ops helper took too long.')));
    req.on('error', (err) => {
      log.warn(`ops helper unreachable: ${err.message}`);
      reject(httpError(503, "The ops helper isn't answering — check: systemctl status behemoth-ops", 'OPS_OFF'));
    });
    req.end(json ? JSON.stringify(json) : undefined);
  });
}

async function helperStatus() {
  try {
    return { available: true, ...(await helper('GET', '/status')) };
  } catch (err) {
    return { available: false, reason: err.message };
  }
}

// -----------------------------------------------------------------------------
// Git (read-only, as Behemoth's user)
// -----------------------------------------------------------------------------
const FMT = '%H%x09%h%x09%s%x09%an%x09%cI';
const parseLog = (text) =>
  text
    .split('\n')
    .filter(Boolean)
    .map((l) => {
      const [sha, short, subject, author, date] = l.split('\t');
      return { sha, short, subject, author, date };
    });

let lastFetch = 0;
async function gitStatus({ fetch = true } = {}) {
  // safe.directory: the checkout usually belongs to another user (whoever
  // cloned it) — git refuses to read it otherwise ("dubious ownership").
  const git = (...a) => run('git', ['-c', `safe.directory=${config.sourceRoot}`, '-C', config.sourceRoot, ...a]);
  const branch = config.ops.branch;
  let fetchError = null;
  if (fetch && Date.now() - lastFetch > 60_000) {
    const f = await git('fetch', '--quiet', 'origin', branch);
    lastFetch = Date.now();
    if (!f.ok) fetchError = f.stderr.trim().slice(0, 200);
  }
  const [head, sym, dirty, counts, waiting, recent] = await Promise.all([
    git('log', '-1', `--format=${FMT}`),
    git('symbolic-ref', '-q', '--short', 'HEAD'),
    git('status', '--porcelain', '--untracked-files=no'),
    git('rev-list', '--left-right', '--count', `HEAD...origin/${branch}`),
    git('log', `--format=${FMT}`, '-n', '50', `HEAD..origin/${branch}`),
    git('log', `--format=${FMT}`, '-n', '25', `origin/${branch}`),
  ]);
  if (!head.ok) return { available: false, reason: `Not a git checkout? ${head.stderr.trim().slice(0, 200)}` };
  const [ahead, behind] = counts.ok ? counts.stdout.trim().split(/\s+/).map(Number) : [null, null];
  return {
    available: true,
    branch,
    onBranch: sym.ok ? sym.stdout.trim() : null, // null = pinned (detached) after a roll-back
    head: parseLog(head.stdout)[0],
    localChanges: dirty.stdout.split('\n').filter(Boolean).length,
    behind,
    ahead,
    waiting: parseLog(waiting.stdout),
    recent: parseLog(recent.stdout),
    fetchedAt: lastFetch ? new Date(lastFetch) : null,
    fetchError,
  };
}

// -----------------------------------------------------------------------------
// npm outdated (slow → cached 6 h, refreshed in the background)
// -----------------------------------------------------------------------------
let npmCache = null;
let npmRunning = null;
async function npmOutdated({ refresh = false } = {}) {
  const fresh = npmCache && Date.now() - npmCache.at < 6 * 3600_000;
  if ((!fresh || refresh) && !npmRunning) {
    npmRunning = (async () => {
      const projects = [];
      for (const rel of config.vuln.lockfiles) {
        const dir = path.resolve(config.installRoot, path.dirname(rel));
        // `npm outdated` exits 1 when something IS outdated — that's not an error.
        const r = await run('npm', ['outdated', '--json', '--long'], { cwd: dir, timeout: 120_000 });
        let list = {};
        try {
          list = JSON.parse(r.stdout || '{}');
        } catch {
          list = null;
        }
        projects.push({
          project: path.dirname(rel),
          error: list === null ? (r.stderr.trim() || 'npm outdated failed').slice(0, 200) : null,
          packages: Object.entries(list || {}).map(([name, v]) => ({ name, current: v.current || null, wanted: v.wanted, latest: v.latest, type: v.type, major: v.current && v.latest && v.current.split('.')[0] !== v.latest.split('.')[0] })),
        });
      }
      npmCache = { at: Date.now(), projects };
    })()
      .catch((err) => log.warn(`npm outdated: ${err.message}`))
      .finally(() => {
        npmRunning = null;
      });
  }
  if (refresh && npmRunning) await npmRunning;
  return { checking: Boolean(npmRunning), checkedAt: npmCache ? new Date(npmCache.at) : null, projects: npmCache?.projects || [] };
}

// -----------------------------------------------------------------------------
// Behemoth's own scheduled jobs (read from what they record)
// -----------------------------------------------------------------------------
async function consoleJobs() {
  const d = db.getClient().db();
  const [scan, flows, mons] = await Promise.all([
    d.collection('socVulnScans').findOne({}, { sort: { startedAt: -1 } }).catch(() => null),
    d.collection('socWorkflows').find({ 'trigger.type': 'schedule' }).toArray().catch(() => []),
    d.collection('uptimeMonitors').find({}, { projection: { name: 1, everySec: 1, enabled: 1, lastCheck: 1 } }).toArray().catch(() => []),
  ]);
  const jobs = [
    { id: 'console:vuln', name: 'Vulnerability scan', every: config.vuln.everyHours ? `every ${config.vuln.everyHours} h` : 'off (VULN_SCAN_EVERY_HOURS=0)', last: scan?.startedAt || null, result: scan?.status || null, where: 'Security → Vuln Scan' },
    { id: 'console:soc', name: 'SOC collector + rules', every: `every ${config.soc.pollSeconds} s`, last: null, result: config.soc.enabled ? 'running' : 'off', where: 'Security' },
    { id: 'console:checks', name: 'Firewall / file-integrity / updates checks', every: 'every 5 min (updates hourly)', last: null, result: config.soc.enabled ? 'running' : 'off', where: 'Security → Posture' },
    ...mons.map((m) => ({ id: `console:uptime:${m._id}`, name: `Uptime: ${m.name}`, every: `every ${m.everySec} s`, last: m.lastCheck?.t || null, result: !m.enabled ? 'paused' : m.lastCheck ? (m.lastCheck.ok ? 'ok' : 'failed') : null, where: 'Uptime' })),
    ...flows.map((w) => ({ id: `console:wf:${w._id}`, name: `Automation: ${w.name}`, every: w.trigger.config.everyMinutes ? `every ${w.trigger.config.everyMinutes} min` : `daily at ${w.trigger.config.dailyAt}`, last: w.stats?.lastRunAt || null, result: !w.enabled ? 'off' : w.stats?.lastStatus || null, where: 'Security → Automations' })),
  ];
  return jobs;
}

// -----------------------------------------------------------------------------
// Actions (through the helper) + their history
// -----------------------------------------------------------------------------
async function record(kind, unit, by, extra = {}) {
  const doc = { kind, unit: unit || null, by, startedAt: new Date(), status: unit ? 'running' : 'done', ...extra };
  const r = await runs().insertOne(doc);
  return { ...doc, _id: r.insertedId };
}

/** Deploy Behemoth itself (deploy.sh), or roll back to an older commit (ref). */
async function deploy({ code, ref, by }) {
  const r = await helper('POST', '/deploy', { json: { code, ref: ref || undefined }, user: by });
  return record(ref ? 'rollback' : 'deploy', r.unit, by, { ref: ref || null });
}
async function apt({ code, mode, by }) {
  const r = await helper('POST', '/apt', { json: { code, mode }, user: by });
  return record(mode === 'all' ? 'apt-all' : 'apt-security', r.unit, by);
}
async function reboot({ code, minutes, by }) {
  const r = await helper('POST', '/reboot', { json: { code, minutes }, user: by });
  return record('reboot', null, by, { minutes, scheduledAt: r.reboot?.scheduledAt || null });
}
async function rebootCancel({ code, by }) {
  await helper('POST', '/reboot/cancel', { json: { code }, user: by });
  return record('reboot-cancel', null, by);
}
async function runJob({ code, id, label, by }) {
  const r = await helper('POST', '/run', { json: { code, id }, user: by });
  return record('run', r.unit || null, by, { job: label || id, service: r.service || null });
}

async function listRuns() {
  return runs().find({}, { projection: { lines: 0 } }).sort({ startedAt: -1 }).limit(100).toArray();
}

// Runs being finished right now (one health check per run, however many polls).
const finishing = new Set();

/** One run; while it runs, its live state + log from the journal (via the helper). */
/**
 * A run on ANOTHER server (Behemoth agent): its agent pushes the log lines and
 * the end into the record itself (agents/index.js runLog) — here only the
 * health check after a successful deploy is added (once).
 */
async function agentRun(r) {
  const id = String(r._id);
  if (r.status !== 'success' || !r.healthUrl || r.health || finishing.has(id)) return { ...r, lines: r.lines || [] };
  finishing.add(id);
  try {
    const health = await checkHealth(r.healthUrl);
    await runs().updateOne({ _id: r._id }, { $set: { health } });
    return { ...r, lines: r.lines || [], health };
  } finally {
    finishing.delete(id);
  }
}

async function getRun(id) {
  let _id;
  try {
    _id = new ObjectId(String(id));
  } catch {
    throw httpError(400, 'Bad run id.');
  }
  const r = await runs().findOne({ _id });
  if (!r) throw httpError(404, 'Run not found.');
  if (r.agentId) return agentRun(r);
  if (!r.unit || r.status !== 'running') return r;
  try {
    const j = await helper('GET', '/job', { query: { unit: r.unit } });
    if (j.done) {
      // Another poll is already finishing it (the health check takes a while).
      if (finishing.has(String(_id))) return { ...r, lines: j.lines, state: 'checking the site' };
      finishing.add(String(_id));
      try {
      const status = j.ok ? 'success' : 'failed';
      // A site deploy with a health URL: is the site answering afterwards?
      const health = status === 'success' && r.healthUrl ? await checkHealth(r.healthUrl) : undefined;
      await runs().updateOne({ _id }, { $set: { status, finishedAt: new Date(), exitCode: j.exitCode, lines: j.lines.slice(-1000), ...(health ? { health } : {}) } });
      // Notifications (notify/): a deploy / job finished.
      require('../soc/bus').publish('ops.run.done', { runId: String(_id), kind: r.kind, job: r.job || r.kind, status, by: r.by, health: health ? (health.ok ? 'OK' : `failed (${health.status || health.error || '?'})`) : undefined });
      return { ...r, status, exitCode: j.exitCode, lines: j.lines, ...(health ? { health } : {}) };
      } finally {
        finishing.delete(String(_id));
      }
    }
    return { ...r, lines: j.lines, state: j.state };
  } catch (err) {
    // The helper restarts during a deploy — try again on the next poll.
    return { ...r, lines: r.lines || [], note: err.message };
  }
}

/**
 * After a successful site deploy: does the site answer (2xx / 3xx) within
 * ~30 s? (A restart can take a moment — a few tries, 5 s apart.)
 */
async function checkHealth(url) {
  let last = null;
  for (let i = 0; i < 6; i += 1) {
    const started = Date.now();
    try {
      const res = await fetch(url, { redirect: 'manual', signal: AbortSignal.timeout(5000), headers: { 'User-Agent': 'Behemoth-Deploy/1.0' } });
      await res.body?.cancel();
      last = { ok: res.status >= 200 && res.status < 400, status: res.status, ms: Date.now() - started, at: new Date() };
      if (last.ok) return last;
    } catch (err) {
      last = { ok: false, status: null, error: String(err.cause?.code || err.message).slice(0, 120), at: new Date() };
    }
    await new Promise((r) => setTimeout(r, 5000));
  }
  return last;
}

/**
 * Runs nobody is watching still need to be finished (status, health check,
 * the notification): every 30 s, look at the ones still "running" here.
 */
async function watchRuns() {
  const open = await runs().find({ status: 'running', unit: { $ne: null }, agentId: { $exists: false } }, { projection: { _id: 1 } }).limit(20).toArray();
  for (const r of open) await getRun(String(r._id)).catch(() => {});
}

async function start() {
  setInterval(() => watchRuns().catch(() => {}), 30_000).unref();
  await runs().createIndex({ startedAt: -1 });
  await runs().createIndex({ startedAt: 1 }, { expireAfterSeconds: 365 * 86400, name: 'startedAt_ttl' });
}

module.exports = { start, helperStatus, helperUp, gitStatus, npmOutdated, consoleJobs, deploy, apt, reboot, rebootCancel, runJob, listRuns, getRun, helper, record };
