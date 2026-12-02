/**
 * =============================================================================
 * maintenance/index.js — Maintenance windows + the change log (the Changes app)
 * =============================================================================
 * MAINTENANCE WINDOWS (maintenanceWindows): planned downtime + notices.
 *   { kind, title, start, end, affects: ['Website', 'API', …], notice
 *     (what people will be told), muteAlerts, phase: scheduled |
 *     active | done | cancelled, createdBy/At, startedAt, endedAt }
 *   kind (KINDS): maintenance | update (scheduled updates) | shutoff |
 *     security (critical security emergency — may start right now)
 *   While one with muteAlerts is ACTIVE, alerts from MUTED_RULES (site /
 *   API down, 5xx spike — what a planned restart causes) are still
 *   recorded, but arrive already acknowledged "maintenance window": no
 *   incident, no desktop toast, no automation (soc/alerts.js asks
 *   mutes()). Everything else (attacks!) alerts as normal.
 *   Start / end → automation triggers maintenance.start / maintenance.end
 *   (checked every minute).
 *   SITES: every window names the sites it affects (`sites`: site ids).
 *   Only sites whose maintenance webhook is CONNECTED can be picked (the
 *   Sites app → Maintenance → Test got a 2xx). Each of them is told, with a
 *   signed Standard Webhooks request (maintenance/webhooks.js):
 *     scheduled  when the window is made — and again when it is changed
 *     started    when it starts (or "started" again if changed while running)
 *     ended      when it ends (on time or early)
 *     cancelled  when it's cancelled, or the site is taken off the window
 *   With no connected site at all, the Maintenance tab is hidden and new
 *   windows are refused (routes/changes.js).
 *
 * CHANGE LOG: one timeline of who changed what, newest first, from what is
 * already recorded —
 *   - SOC events with category account / admin / change from apps
 *     (SOC_APP_SECURITY_LOGS: users, passwords, 2FA resets, settings…) and
 *     Behemoth itself (.env edits, files, blocks, rules, automations,
 *     playbooks…) — kept as long as SOC_EVENT_RETENTION_DAYS
 *   - deploys: Behemoth's own git checkout's reflog (BEHEMOTH_ROOT — every
 *     pull / reset / checkout, with its time), when it is a git checkout,
 *     and the sites' deploy-config runs (opsRuns kind site-deploy)
 *   - maintenance windows (scheduled / started / ended / cancelled)
 * PER SITE (changes({ site })): only what concerns that one site —
 *   - SOC change events tagged with it (fields.siteId) or about it
 *     (fields.target = its name: the Sites app's own audit events)
 *   - its deploy runs, and the reflog of ITS folder when that is a git
 *     checkout on this server (a site on another server: its agent doesn't
 *     share git history, so only the deploy runs show)
 *   - the windows that name it
 * =============================================================================
 */

const { execFile } = require('node:child_process');
const { ObjectId } = require('mongodb');
const config = require('../config/env');
const db = require('../config/db');
const log = require('../utils/logger')('maintenance');
const webhooks = require('./webhooks');

const DAY = 86400_000;
const httpError = (status, message) => Object.assign(new Error(message), { status });
const windows = () => db.getClient().db().collection('maintenanceWindows');

/** What kind of notice a window is (a notice's colour + label follow it). */
const KINDS = ['maintenance', 'update', 'shutoff', 'security'];

/** Rules whose alerts a planned restart / outage would cause. */
const MUTED_RULES = new Set(['uptime.down', 'web.server_errors']);

function oid(id) {
  try {
    return new ObjectId(String(id));
  } catch {
    throw httpError(400, 'Bad window id.');
  }
}

// -----------------------------------------------------------------------------
// Windows (CRUD — admins)
// -----------------------------------------------------------------------------
function clean(b = {}) {
  const title = String(b.title || '').trim().slice(0, 120);
  if (!title) throw httpError(400, 'Say what the maintenance is.');
  const start = new Date(b.start);
  const end = new Date(b.end);
  if (Number.isNaN(start.getTime()) || Number.isNaN(end.getTime())) throw httpError(400, 'Pick a start and an end.');
  if (end <= start) throw httpError(400, 'The end must be after the start.');
  if (end - start > 7 * DAY) throw httpError(400, 'A window can be at most 7 days.');
  const affects = (Array.isArray(b.affects) ? b.affects : String(b.affects || '').split(','))
    .map((x) => String(x).trim().slice(0, 40))
    .filter(Boolean)
    .slice(0, 10);
  const kind = KINDS.includes(b.kind) ? b.kind : 'maintenance';
  return { kind, title, start, end, affects, notice: String(b.notice || '').trim().slice(0, 500), muteAlerts: b.muteAlerts !== false };
}

/**
 * The sites a window affects: ids of CONNECTED sites only, at least one.
 * `keep` = ids already on the window — they stay allowed even if their
 * webhook broke since (so an old window can still be edited / ended).
 */
async function cleanSites(value, keep = []) {
  const want = [...new Set((Array.isArray(value) ? value : []).map(String))].slice(0, 100);
  const ok = new Set([...(await webhooks.connectedSites()).map((s) => s.id), ...keep.map(String)]);
  const bad = want.filter((id) => !ok.has(id));
  if (bad.length) throw httpError(400, 'Only sites with a connected maintenance webhook can be picked (Sites app → Maintenance → Test).');
  if (!want.length) throw httpError(400, 'Pick at least one site to tell.');
  return want;
}

/** The webhook type that tells a site where a window stands right now. */
const stateType = (w) => (w.phase === 'active' ? 'maintenance.started' : 'maintenance.scheduled');

/** Every window (newest first), each with `deliveries`: how telling its sites went. */
async function list({ include = 'all' } = {}) {
  const q = include === 'upcoming' ? { phase: { $in: ['scheduled', 'active'] } } : {};
  const ws = await windows().find(q).sort({ start: -1 }).limit(200).toArray();
  const d = await webhooks.deliveries(ws.map((w) => w._id)).catch(() => ({}));
  return ws.map((w) => ({ ...w, sites: w.sites || [], deliveries: d[String(w._id)] || [] }));
}

async function create(b, by) {
  const doc = { ...clean(b), sites: await cleanSites(b.sites), phase: 'scheduled', createdBy: by, createdAt: new Date() };
  if (doc.end < new Date()) throw httpError(400, 'That window is already over.');
  const r = await windows().insertOne(doc);
  invalidate();
  // Tell the sites it's planned (tick() then sends "started" if it starts now).
  await webhooks.enqueue({ ...doc, _id: r.insertedId }, 'maintenance.scheduled', doc.sites);
  await tick();
  return windows().findOne({ _id: r.insertedId });
}

async function update(id, b, by) {
  const cur = await windows().findOne({ _id: oid(id) });
  if (!cur) throw httpError(404, 'Window not found.');
  if (cur.phase === 'done' || cur.phase === 'cancelled') throw httpError(400, 'That window is over — schedule a new one.');
  const set = { ...clean(b), sites: await cleanSites(b.sites, cur.sites || []), updatedBy: by, updatedAt: new Date() };
  await windows().updateOne({ _id: cur._id }, { $set: set });
  invalidate();
  const w = { ...cur, ...set };
  // Sites taken off the window: it's cancelled for them. The rest (and any
  // new ones) get its new state.
  const removed = (cur.sites || []).filter((x) => !set.sites.includes(String(x)));
  if (removed.length) await webhooks.enqueue(w, 'maintenance.cancelled', removed);
  await webhooks.enqueue(w, stateType(w), set.sites);
  await tick();
  return windows().findOne({ _id: cur._id });
}

/** Cancel (scheduled) or end now (active). */
async function stop(id, by) {
  const cur = await windows().findOne({ _id: oid(id) });
  if (!cur) throw httpError(404, 'Window not found.');
  if (cur.phase === 'scheduled') {
    await windows().updateOne({ _id: cur._id }, { $set: { phase: 'cancelled', cancelledBy: by, cancelledAt: new Date() } });
    await webhooks.enqueue(cur, 'maintenance.cancelled', cur.sites || []);
  } else if (cur.phase === 'active') {
    // Keep the planned end for the change log ("scheduled … → planned end").
    await windows().updateOne({ _id: cur._id }, { $set: { end: new Date(), plannedEnd: cur.end, endedEarlyBy: by } });
  } else throw httpError(400, 'That window is already over.');
  invalidate();
  await tick();
  return windows().findOne({ _id: cur._id });
}

// -----------------------------------------------------------------------------
// Active window + muting (asked by soc/alerts.js on every new alert)
// -----------------------------------------------------------------------------
let activeCache = { at: 0, list: [] };
const invalidate = () => {
  activeCache = { at: 0, list: [] };
};

async function active() {
  if (Date.now() - activeCache.at < 30_000) return activeCache.list;
  const now = new Date();
  const list = await windows()
    .find({ phase: { $nin: ['cancelled'] }, start: { $lte: now }, end: { $gt: now } })
    .toArray()
    .catch(() => []);
  activeCache = { at: Date.now(), list };
  return list;
}

/** Should a new alert from this rule be muted right now? → the window, or null. */
async function mutes(ruleId) {
  if (!MUTED_RULES.has(ruleId)) return null;
  return (await active()).find((w) => w.muteAlerts) || null;
}

/** Every minute: scheduled → active → done, with automation triggers. */
async function tick() {
  const now = new Date();
  const bus = require('../soc/bus');
  const starting = await windows().find({ phase: 'scheduled', start: { $lte: now }, end: { $gt: now } }).toArray();
  for (const w of starting) {
    await windows().updateOne({ _id: w._id }, { $set: { phase: 'active', startedAt: now } });
    bus.publish('maintenance.start', { title: w.title, affects: w.affects.join(', '), notice: w.notice, end: w.end, by: 'maintenance' });
    await webhooks.enqueue({ ...w, phase: 'active' }, 'maintenance.started', w.sites || []);
    log.info(`Maintenance started: ${w.title}`);
  }
  const ending = await windows().find({ phase: { $in: ['scheduled', 'active'] }, end: { $lte: now } }).toArray();
  for (const w of ending) {
    await windows().updateOne({ _id: w._id }, { $set: { phase: 'done', endedAt: now } });
    if (w.phase === 'active') bus.publish('maintenance.end', { title: w.title, affects: w.affects.join(', '), by: 'maintenance' });
    // Sent even if it never started here (Behemoth was down for all of it):
    // the sites were told it's planned, so they must hear it's over.
    await webhooks.enqueue({ ...w, phase: 'done' }, 'maintenance.ended', w.sites || []);
    log.info(`Maintenance ended: ${w.title}`);
  }
  if (starting.length || ending.length) invalidate();
}

// -----------------------------------------------------------------------------
// Change log
// -----------------------------------------------------------------------------
const CHANGE_CATEGORIES = ['account', 'admin', 'change'];

/**
 * A git checkout's reflog: when it moved (deploys, pulls, resets).
 * Behemoth's own (BEHEMOTH_ROOT) by default, or a site's folder. A folder
 * that isn't a checkout (or that Behemoth's user can't read) → no rows.
 */
function reflog(limit = 200, dir = config.sourceRoot) {
  return new Promise((resolve) => {
    execFile('git', ['-c', `safe.directory=${dir}`, '-C', dir, 'reflog', 'show', '--date=iso-strict', `--format=%h%x09%gd%x09%gs%x09%s`, '-n', String(limit)], { timeout: 10_000, env: { PATH: process.env.PATH, LANG: 'C' } }, (err, stdout) => {
      if (err) return resolve({ error: 'git reflog unavailable', rows: [] });
      const rows = [];
      for (const line of String(stdout).split('\n')) {
        const [sha, selector, action, subject] = line.split('\t');
        const m = /\{(.+)\}/.exec(selector || '');
        if (!sha || !m) continue;
        const t = new Date(m[1]);
        if (Number.isNaN(t.getTime())) continue;
        // pull / merge / reset / checkout = the code on the server changed (a deploy or a switch).
        if (!/^(pull|merge|reset|checkout|rebase|commit)/.test(action || '')) continue;
        rows.push({ t, sha, action, subject });
      }
      return resolve({ rows });
    });
  });
}

/** The sites' deploy-config runs (opsRuns) since then — all, or one site's. */
async function siteDeployRuns(since, siteId) {
  const runs = await db
    .getClient()
    .db()
    .collection('opsRuns')
    .find({ kind: 'site-deploy', startedAt: { $gte: since }, ...(siteId ? { siteId } : {}) }, { projection: { startedAt: 1, by: 1, job: 1, status: 1, unit: 1 } })
    .sort({ startedAt: -1 })
    .limit(500)
    .toArray();
  return runs.map((r) => ({ t: r.startedAt, source: 'deploy', kind: 'site-deploy', who: r.by || '—', text: `Ran deploy ${r.job || ''}${r.status && r.status !== 'running' ? ` — ${r.status}` : ''}`, target: r.unit || null, severity: 'info', outcome: r.status === 'failed' ? 'failure' : undefined }));
}

/**
 * @param {{ days?: number, source?: 'app'|'console'|'deploy'|'maintenance', q?: string, site?: string }} o
 *   site: a site id → only what concerns that site ('' / none = everything)
 */
async function changes({ days = 14, source, q, site } = {}) {
  const d = Math.max(1, Math.min(Number(days) || 14, 365));
  const since = new Date(Date.now() - d * DAY);
  const out = [];
  let siteDoc = null;
  if (site) {
    siteDoc = ObjectId.isValid(String(site)) ? await db.getClient().db().collection('sites').findOne({ _id: new ObjectId(String(site)) }, { projection: { name: 1, root: 1, location: 1 } }) : null;
    if (!siteDoc) throw httpError(404, 'No such site.');
  }
  const siteId = siteDoc ? String(siteDoc._id) : null;
  if (!source || source === 'app' || source === 'console') {
    // One site: events tagged with it, or the audit events about it (target = its name).
    const aboutSite = siteDoc ? { $or: [{ 'fields.siteId': siteId }, { 'fields.target': siteDoc.name }] } : {};
    const evs = await db
      .getClient()
      .db()
      .collection('socEvents')
      .find({ t: { $gte: since }, 'fields.category': { $in: CHANGE_CATEGORIES }, ...(source ? { source } : { source: { $in: ['app', 'console'] } }), ...aboutSite }, { projection: { t: 1, source: 1, type: 1, user: 1, srcip: 1, message: 1, severity: 1, 'fields.target': 1, 'fields.outcome': 1 } })
      .sort({ t: -1 })
      .limit(1000)
      .toArray();
    for (const e of evs) out.push({ t: e.t, source: e.source, kind: e.type, who: e.user || '—', ip: e.srcip || null, text: e.message, target: e.fields?.target || null, severity: e.severity, outcome: e.fields?.outcome });
  }
  if (!source || source === 'deploy') {
    // Behemoth's own checkout — or, for one site, ITS folder (on this server only).
    const r = siteDoc ? (siteDoc.location === 'local' && siteDoc.root ? await reflog(200, siteDoc.root) : { rows: [] }) : await reflog();
    // A commit's reflog text already contains its subject — don't repeat it.
    for (const x of r.rows) if (x.t >= since) out.push({ t: x.t, source: 'deploy', kind: x.action.split(':')[0], who: 'git', text: `${x.action}${x.subject && !x.action.includes(x.subject) ? ` — ${x.subject}` : ''}`, target: x.sha, severity: 'info' });
    out.push(...(await siteDeployRuns(since, siteId).catch(() => [])));
  }
  if (!source || source === 'maintenance') {
    const ws = await windows()
      .find({ $or: [{ createdAt: { $gte: since } }, { startedAt: { $gte: since } }, { endedAt: { $gte: since } }, { cancelledAt: { $gte: since } }], ...(siteId ? { sites: siteId } : {}) })
      .toArray();
    for (const w of ws) {
      if (w.createdAt >= since) out.push({ t: w.createdAt, source: 'maintenance', kind: 'scheduled', who: w.createdBy, text: `Scheduled "${w.title}" for ${w.start.toISOString()} → ${(w.plannedEnd || w.end).toISOString()}`, severity: 'info' });
      if (w.startedAt && w.startedAt >= since) out.push({ t: w.startedAt, source: 'maintenance', kind: 'started', who: 'console', text: `Maintenance started: ${w.title}`, severity: 'low' });
      if (w.endedAt && w.endedAt >= since) out.push({ t: w.endedAt, source: 'maintenance', kind: 'ended', who: w.endedEarlyBy || 'console', text: `Maintenance ended${w.endedEarlyBy ? ' early' : ''}: ${w.title}`, severity: 'info' });
      if (w.cancelledAt && w.cancelledAt >= since) out.push({ t: w.cancelledAt, source: 'maintenance', kind: 'cancelled', who: w.cancelledBy, text: `Cancelled "${w.title}"`, severity: 'info' });
    }
  }
  let rows = out.sort((a, b) => b.t - a.t);
  const needle = String(q || '').trim().toLowerCase();
  if (needle) rows = rows.filter((r) => `${r.who} ${r.text} ${r.kind} ${r.target || ''}`.toLowerCase().includes(needle));
  return { days: d, site: siteDoc ? { id: siteId, name: siteDoc.name, gitHistory: siteDoc.location === 'local' } : null, retentionDays: config.soc.retentionDays, rows: rows.slice(0, 1000) };
}

async function start() {
  await windows().createIndex({ phase: 1, start: 1, end: 1 });
  await webhooks.start();
  await tick();
  setInterval(() => tick().catch((err) => log.warn(`Maintenance tick: ${err.message}`)), 60_000).unref();
}

module.exports = { KINDS, start, list, create, update, stop, active, mutes, changes, tick, MUTED_RULES };
