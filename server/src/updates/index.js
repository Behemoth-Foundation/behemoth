/**
 * =============================================================================
 * updates/index.js — The Updates app: everything that needs updating, one place
 * =============================================================================
 * READING (as Behemoth's own user — nothing is changed):
 *   overview()  · Ubuntu updates waiting (security / other) + reboot needed
 *                 (services/security.js updates())
 *               · Node.js: running vs installed vs what apt can install
 *                 (`apt-cache policy nodejs` — the NodeSource repository)
 *               · each LOCAL site's npm audit: how many vulnerabilities, how
 *                 many have a SAFE fix (no major / breaking upgrade) — the
 *                 ones `npm audit fix` will take (npmAudit(), cached 6 h)
 *               · Behemoth itself: newer SIGNED releases (services/updates.js)
 *               · the Security app's open Vuln Scan findings, by category
 *               · Docker images (Vessels on): newer image in the registry for
 *                 the tag a container uses (dockerImages(), cached 6 h)
 *               · custom apps (.bhm) that publish updates: a newer version?
 *                 (bhm/updates.js, cached 6 h)
 *               · the last update runs
 * DOING — runUpdate(plan): ops-helper/update.js, in this order: Ubuntu →
 *   Node.js → npm audit fix per site (as the folder's owner; health check
 *   or roll back) → reboot.
 *     helper  (a real server): the ROOT ops helper runs it in a unit, after
 *             checking the plan and the person's SERVER CODE.
 *     direct  (development / Docker — no root helper): npm fixes only, for
 *             folders Behemoth's own user owns. Ubuntu / Node.js / reboot
 *             need a real server.
 *     host    (Phase 18b — Behemoth in Docker WITH a host agent, agents/
 *             host.js): Ubuntu updates + reboot run on the HOST through its
 *             Go agent (host.upgrade — the AGENT's code), the log streams
 *             into the run like an agent deploy's. Node.js comes with the
 *             image there; npm fixes run on their own (not in one plan).
 *   Optional ANNOUNCE: a maintenance window (kind "Scheduled update") for
 *   the chosen sites — they're told by their signed webhooks, outage alerts
 *   are muted — ended when the update finishes.
 *   Every run is an opsRuns record (kind 'update'), so the Deploy app's
 *   history has it too, and Notifications hears "deploy / job finished".
 *   When one finishes, a Vuln Scan starts by itself, so Security (and this
 *   app) show what's left.
 * Behemoth's own update (a signed release) is applySelf() → services/updates.js.
 * =============================================================================
 */

const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { execFile, spawn } = require('node:child_process');
const { ObjectId } = require('mongodb');
const config = require('../config/env');
const db = require('../config/db');
const log = require('../utils/logger')('updates');

const httpError = (status, message, code) => Object.assign(new Error(message), { status, code });
const runs = () => db.getClient().db().collection('opsRuns');
const UPDATE_JS = path.resolve(__dirname, '..', '..', '..', 'ops-helper', 'update.js');
const isLinux = process.platform === 'linux';
const ops = () => require('../services/ops');

function run(cmd, args, { cwd, timeout = 60_000 } = {}) {
  return new Promise((resolve) => {
    execFile(cmd, args, { cwd, timeout, maxBuffer: 32 * 1024 * 1024, env: { PATH: process.env.PATH, HOME: process.env.HOME || os.tmpdir(), LANG: 'C', npm_config_update_notifier: 'false' } }, (err, stdout, stderr) =>
      resolve({ ok: !err, code: err?.code ?? 0, stdout: String(stdout || ''), stderr: String(stderr || err?.message || '') }),
    );
  });
}

const hostAgent = () => require('../agents/host');
const mode = async () => (config.container ? ((await hostAgent().active()) ? 'host' : 'container') : ops().helperUp() ? 'helper' : 'direct');

/** In Docker with a host agent: the HOST's Ubuntu updates (or null / why not). */
async function hostApt() {
  const h = await hostAgent().active();
  if (!h) return null;
  if (!h.online) return { available: false, reason: `The host agent on "${h.name}" is offline.`, host: h.name };
  try {
    return { ...(await hostAgent().send('host.updates', {}, { by: 'updates', timeoutMs: 90_000 })), host: h.name };
  } catch (err) {
    return { error: err.message, host: h.name };
  }
}

// -----------------------------------------------------------------------------
// Node.js versions
// -----------------------------------------------------------------------------
async function nodeInfo() {
  const out = { running: process.version, installed: null, candidate: null };
  const v = await run('node', ['--version'], { timeout: 10_000 });
  if (v.ok) out.installed = v.stdout.trim();
  if (isLinux) {
    const p = await run('apt-cache', ['policy', 'nodejs'], { timeout: 20_000 });
    const m = /Candidate:\s*(\S+)/.exec(p.stdout);
    if (m && m[1] !== '(none)') out.candidate = `v${m[1].replace(/-.*$/, '')}`;
  }
  const parts = (s) => (String(s || '').match(/(\d+)\.(\d+)\.(\d+)/) || []).slice(1).map(Number);
  const [a, b] = [parts(out.candidate), parts(out.installed)];
  out.newer = a.length === 3 && b.length === 3 && (a[0] - b[0] || a[1] - b[1] || a[2] - b[2]) > 0;
  out.restartNeeded = Boolean(out.installed && out.installed !== out.running);
  return out;
}

// -----------------------------------------------------------------------------
// npm audit per local site (read-only, cached)
// -----------------------------------------------------------------------------
let npmCache = null; // { at, sites: [...] }
let npmRunning = null;

async function auditSite(site) {
  const lock = path.join(site.root, 'package-lock.json');
  const base = { siteId: String(site._id), site: site.name, dir: site.root, process: site.process || { kind: 'none' }, healthUrl: site.healthUrl || null };
  if (!fs.existsSync(path.join(site.root, 'package.json'))) return null; // not a Node project
  if (!fs.existsSync(lock)) return { ...base, error: 'no package-lock.json (npm audit needs one)' };
  const r = await run('npm', ['audit', '--omit=dev', '--json'], { cwd: site.root, timeout: 180_000 });
  let j;
  try {
    j = JSON.parse(r.stdout || '{}');
  } catch {
    return { ...base, error: (r.stderr || 'npm audit failed').trim().slice(0, 200) };
  }
  if (j.error) return { ...base, error: String(j.error.summary || j.error.code || 'npm audit failed').slice(0, 200) };
  const vulns = Object.values(j.vulnerabilities || {});
  // Safe = `npm audit fix` takes it: a fix exists and isn't a semver-major upgrade.
  const safe = vulns.filter((v) => v.fixAvailable === true || (v.fixAvailable && !v.fixAvailable.isSemVerMajor)).length;
  let owner = null;
  try {
    owner = fs.statSync(site.root).uid;
  } catch {
    /* unknown */
  }
  return { ...base, total: vulns.length, bySeverity: j.metadata?.vulnerabilities || {}, safe, needsForce: vulns.length - safe, top: vulns.slice(0, 8).map((v) => ({ name: v.name, severity: v.severity, fix: v.fixAvailable === true ? 'safe' : v.fixAvailable?.isSemVerMajor ? 'major' : v.fixAvailable ? 'safe' : 'none' })), ownedByBehemoth: owner === process.getuid?.() };
}

async function npmAudit({ refresh = false } = {}) {
  const fresh = npmCache && Date.now() - npmCache.at < 6 * 3600_000;
  if ((refresh || !fresh) && !npmRunning) {
    npmRunning = (async () => {
      const sites = await db.getClient().db().collection('sites').find({ location: { $ne: 'agent' } }).toArray();
      const list = [];
      for (const s of sites) {
        try {
          const a = await auditSite(s);
          if (a) list.push(a);
        } catch (err) {
          list.push({ siteId: String(s._id), site: s.name, error: err.message });
        }
      }
      npmCache = { at: Date.now(), sites: list };
    })().finally(() => {
      npmRunning = null;
    });
  }
  if (refresh && npmRunning) await npmRunning;
  return { checking: Boolean(npmRunning), checkedAt: npmCache ? new Date(npmCache.at) : null, sites: npmCache?.sites || [] };
}

// -----------------------------------------------------------------------------
// Overview
// -----------------------------------------------------------------------------
// -----------------------------------------------------------------------------
// Docker images (Vessels): newer image for a running container — cached 6 h
// (each check asks every image's registry)
// -----------------------------------------------------------------------------
let imageCache = { at: 0, data: null };
async function dockerImages({ refresh = false } = {}) {
  const vessels = require('../services/vessels');
  if (!require('../services/apps').isEnabled('vessels') || vessels.unavailable()) return null;
  if (!refresh && imageCache.data && Date.now() - imageCache.at < 6 * 3600_000) return imageCache.data;
  try {
    const r = await vessels.helper('GET', '/images/updates', { user: 'updates', timeout: 10 * 60_000 });
    // Which site stack (if any) runs each image — "Pull + Up" happens there.
    const stacks = await vessels
      .helper('GET', '/containers', { user: 'updates' })
      .then((c) => c.containers)
      .catch(() => []);
    for (const row of r.images) row.projects = [...new Set(stacks.filter((c) => c.image === row.image && c.compose).map((c) => c.compose.project))];
    imageCache = { at: Date.now(), data: r };
    return r;
  } catch (err) {
    return { error: err.message, images: [] };
  }
}

async function overview() {
  const security = require('../services/security');
  const vuln = require('../soc/vuln');
  const [apt, node, npm, self, findings, last, connected, images, customApps] = await Promise.all([
    config.container ? hostApt() : isLinux ? security.updates().catch((err) => ({ error: err.message })) : Promise.resolve(null),
    nodeInfo(),
    npmAudit(),
    require('../services/updates')
      .check()
      .catch((err) => ({ error: err.message })),
    vuln.findings({ status: 'open', limit: 300 }).catch(() => []),
    runs().find({ kind: 'update' }, { projection: { lines: 0 } }).sort({ startedAt: -1 }).limit(10).toArray(),
    require('../maintenance/webhooks')
      .connectedSites()
      .catch(() => []),
    dockerImages(),
    require('../bhm/updates')
      .check()
      .catch((err) => ({ error: err.message })),
  ]);
  const byCat = {};
  for (const f of findings) byCat[f.category] = (byCat[f.category] || 0) + 1;
  return {
    mode: await mode(),
    apt,
    node,
    npm,
    self,
    findings: { byCategory: byCat, list: findings.slice(0, 60).map((f) => ({ id: f._id, category: f.category, title: f.title, severity: f.severity, package: f.package || null, version: f.version || null, fixed: f.fixedIn || f.fixed || null, projects: f.projects || null })) },
    runs: last.map((r) => ({ id: String(r._id), status: r.status, startedAt: r.startedAt, finishedAt: r.finishedAt || null, by: r.by, plan: r.plan || null, error: r.error || null })),
    connected,
    images,
    customApps,
  };
}

// -----------------------------------------------------------------------------
// Running an update
// -----------------------------------------------------------------------------
/** The browser's choices → a plan for update.js (sites come from the database). */
async function buildPlan(b) {
  const plan = { apt: ['security', 'all'].includes(b.apt) ? b.apt : null, node: b.node === true, npm: [], reboot: null };
  const ids = (Array.isArray(b.npm) ? b.npm : []).map(String).filter((x) => ObjectId.isValid(x));
  if (ids.length) {
    const sites = await db
      .getClient()
      .db()
      .collection('sites')
      .find({ _id: { $in: ids.map((x) => new ObjectId(x)) }, location: { $ne: 'agent' } })
      .toArray();
    for (const s of sites) plan.npm.push({ siteId: String(s._id), site: s.name, dir: s.root, process: s.process || { kind: 'none' }, healthUrl: s.healthUrl || null });
  }
  if (b.reboot) plan.reboot = { minutes: Math.max(1, Math.min(1440, Math.round(Number(b.reboot.minutes) || 5))), always: b.reboot.always === true };
  if (!plan.apt && !plan.node && !plan.npm.length) throw httpError(400, 'Pick something to update.');
  return plan;
}

const summary = (plan) => ({ apt: plan.apt, node: plan.node, npm: plan.npm.map((s) => s.site), reboot: plan.reboot });

async function announce(a, plan, by) {
  if (!a || !Array.isArray(a.sites) || !a.sites.length) return null;
  const minutes = Math.max(5, Math.min(240, Math.round(Number(a.minutes) || 30)));
  const what = [plan.apt && 'Ubuntu', plan.node && 'Node.js', plan.npm.length && 'npm packages', plan.reboot && 'reboot'].filter(Boolean).join(', ');
  const w = await require('../maintenance').create({ kind: 'update', title: `Updates: ${what}`, start: new Date(), end: new Date(Date.now() + minutes * 60_000), sites: a.sites, notice: String(a.notice || `We're installing updates (${what}). The site may be briefly unavailable.`).slice(0, 500), muteAlerts: true }, by);
  return w;
}

async function runUpdate(b, by) {
  const plan = await buildPlan(b);
  const m = await mode();
  if (m === 'host' && plan.node) throw httpError(400, 'In Docker, Node.js comes with Behemoth\'s image — a new image brings a new Node.js.');
  if (m === 'host' && (plan.apt || plan.reboot)) return runOnHost(plan, b, by);
  if (m !== 'helper' && (plan.apt || plan.node || plan.reboot)) throw httpError(400, m === 'container' ? 'In Docker, the system and Node.js are updated by building a new image (docker compose build) — only sites can be updated here.' : 'Ubuntu, Node.js and reboot updates need a real server (the root ops helper).');
  if (await runs().findOne({ kind: 'update', status: 'running' })) throw httpError(409, 'An update is already running.', 'BUSY');

  if (m === 'helper') {
    const r = await ops().helper('POST', '/update', { json: { code: b.code, plan }, user: by }); // the helper checks the code + plan
    const window = await announce(b.announce, plan, by).catch((err) => log.warn(`Announcing the update: ${err.message}`));
    const rec = await ops().record('update', r.unit, by, { job: 'Updates', plan: summary(plan), windowId: window ? String(window._id) : null });
    return { run: { id: String(rec._id) }, auditNote: `update ${JSON.stringify(summary(plan))}` };
  }

  // Direct: npm fixes only, for folders Behemoth's own user owns.
  for (const s of plan.npm) {
    let uid = null;
    try {
      uid = fs.statSync(s.dir).uid;
    } catch {
      /* missing */
    }
    if (uid !== process.getuid?.()) throw httpError(400, `${s.site}: its folder isn't Behemoth's own — on a real server the ops helper updates it as its owner.`);
  }
  const window = await announce(b.announce, plan, by).catch((err) => log.warn(`Announcing the update: ${err.message}`));
  const rec = await ops().record('update', null, by, { job: 'Updates', plan: summary(plan), windowId: window ? String(window._id) : null, status: 'running', lines: [] });
  const id = rec._id;
  const p = spawn(process.execPath, [UPDATE_JS], { stdio: ['pipe', 'pipe', 'pipe'], env: { PATH: process.env.PATH, HOME: process.env.HOME || os.tmpdir(), LANG: 'C' } });
  let buf = '';
  const lines = [];
  let result = null;
  let error = null;
  p.stdout.on('data', (d) => {
    buf += d.toString('utf8');
    let i;
    while ((i = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, i);
      buf = buf.slice(i + 1);
      lines.push(line);
      try {
        const msg = JSON.parse(line);
        if (msg.t === 'result') result = msg;
        if (msg.t === 'error') error = msg.msg;
      } catch {
        /* plain */
      }
    }
  });
  const flush = setInterval(() => runs().updateOne({ _id: id }, { $set: { lines: lines.slice(-1000) } }).catch(() => {}), 2000);
  p.on('close', async (code) => {
    clearInterval(flush);
    const status = code === 0 && !error ? 'success' : 'failed';
    await runs().updateOne({ _id: id }, { $set: { status, finishedAt: new Date(), exitCode: code, lines: lines.slice(-1000), result, error } });
    require('../soc/bus').publish('ops.run.done', { runId: String(id), kind: 'update', job: 'Updates', status, by });
  });
  p.stdin.end(JSON.stringify(plan));
  return { run: { id: String(id) }, auditNote: `update ${JSON.stringify(summary(plan))}` };
}

/**
 * Ubuntu updates (+ reboot) on the HOST, through the host agent. The run is
 * an agent run (agentId): the agent streams its unit's journal into it
 * (agents/index.js runLog), and "finished" comes the same way.
 */
async function runOnHost(plan, b, by) {
  if (plan.node || plan.npm.length) throw httpError(400, 'On the host, Ubuntu updates and the reboot run on their own — update the sites\' npm packages separately.');
  if (await runs().findOne({ kind: 'update', status: 'running' })) throw httpError(409, 'An update is already running.', 'BUSY');
  const h = await hostAgent().active();
  const rec = await ops().record('update', 'agent', by, { job: 'Updates (host)', plan: summary(plan), agentId: h.agentId, host: h.name, lines: [] });
  let window = null;
  try {
    const r = await hostAgent().send('host.upgrade', { apt: plan.apt || '', reboot: plan.reboot, runId: String(rec._id), code: b.code }, { by });
    await runs().updateOne({ _id: rec._id }, { $set: { unit: r.unit } });
    window = await announce(b.announce, plan, by).catch((err) => log.warn(`Announcing the update: ${err.message}`));
    if (window) await runs().updateOne({ _id: rec._id }, { $set: { windowId: String(window._id) } });
  } catch (err) {
    await runs().deleteOne({ _id: rec._id });
    throw err;
  }
  return { run: { id: String(rec._id) }, auditNote: `update on the host ${JSON.stringify(summary(plan))}` };
}

/** A run with its result (the runner's JSON lines — journal text on a real server). */
async function getRun(id) {
  const r = await ops().getRun(id);
  if (r.kind !== 'update') throw httpError(404, 'Not an update run.');
  const lines = (r.lines || []).map((l) => (typeof l === 'string' ? l : l.text || ''));
  const events = [];
  for (const l of lines) {
    const at = l.indexOf('{"t":');
    if (at < 0) continue;
    try {
      events.push(JSON.parse(l.slice(at)));
    } catch {
      /* not one of ours */
    }
  }
  return {
    id: String(r._id),
    status: r.status,
    startedAt: r.startedAt,
    finishedAt: r.finishedAt || null,
    by: r.by,
    plan: r.plan,
    result: r.result || events.find((e) => e.t === 'result') || null,
    error: r.error || events.find((e) => e.t === 'error')?.msg || null,
    // A host run (agent) has plain journal lines, not the runner's JSON.
    log: r.agentId ? lines : events.filter((e) => e.t === 'log' || e.t === 'step').map((e) => (e.t === 'step' ? `— ${e.step}${e.site ? `: ${e.site}` : ''}${e.mode ? ` (${e.mode})` : ''}` : e.msg)),
  };
}

/** Behemoth itself: a newer signed release (services/updates.js does the work). */
async function applySelf(b, by) {
  const r = await require('../services/updates').apply({ code: b.code, version: String(b.version || ''), by });
  return { ...r, auditNote: `self-update to ${b.version}` };
}

// -----------------------------------------------------------------------------
// When an update finishes: end its maintenance window, re-scan.
// -----------------------------------------------------------------------------
let subscribed = false;
function start() {
  if (subscribed) return;
  subscribed = true;
  require('../soc/bus').subscribe(async ({ type, ctx }) => {
    if (type !== 'ops.run.done' || ctx.kind !== 'update') return;
    try {
      const r = await runs().findOne({ _id: new ObjectId(ctx.runId) });
      if (r?.windowId) await require('../maintenance').stop(r.windowId, 'updates').catch(() => {});
      npmCache = null; // the next look audits again
      const vuln = require('../soc/vuln');
      if (!vuln.isRunning()) vuln.scan({ by: 'updates', trigger: 'after update' }).catch(() => {});
    } catch (err) {
      log.warn(`After the update: ${err.message}`);
    }
  });
}

module.exports = { overview, dockerImages, npmAudit, runUpdate, getRun, applySelf, nodeInfo, buildPlan, start };
