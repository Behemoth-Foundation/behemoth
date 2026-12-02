/**
 * =============================================================================
 * soc/vuln/index.js — The vulnerability scanner (Security → Vuln Scan tab)
 * =============================================================================
 * One scan = these parts, one after the other (each can fail or be
 * "unavailable" on its own without spoiling the rest):
 *   npm      npm packages (VULN_SCAN_LOCKFILES) vs OSV.dev     (packages.js)
 *   os       installed Ubuntu packages vs OSV.dev               (packages.js)
 *   ports    public listeners vs the firewall                   (host.js)
 *   config   SSH, nginx, .env permissions, automatic updates    (host.js)
 *   node     Node.js security releases                          (host.js)
 *   web      our sites: certificate, old TLS, redirect, headers (web.js)
 *
 * Findings (socVulnFindings, _id = a stable key such as
 * "npm|express@4.17.1|GHSA-rv95-896h-c2vc"):
 *   status  open      seen in the latest scan of its part
 *           fixed     a later scan of that part didn't see it any more
 *                     (forgotten 90 days later); seen again → open again
 *           accepted  a person decided to live with it (reason, by, until);
 *                     back to open when "until" passes
 * A part that FAILED or was unavailable never marks anything fixed (no data
 * ≠ no problem).
 *
 * New high / critical findings raise ONE event per scan
 * (vuln.scan.new_findings) → rule vuln.new_findings → an alert (and so an
 * incident) about "vuln-scan".
 *
 * Schedule: every VULN_SCAN_EVERY_HOURS (0 = only when someone presses
 * "Scan now"). Only one scan runs at a time.
 * =============================================================================
 */

const config = require('../../config/env');
const store = require('../store');
const normalize = require('../normalize');
const packages = require('./packages');
const host = require('./host');
const web = require('./web');
const log = require('../../utils/logger')('vuln');

const DAY = 24 * 60 * 60 * 1000;
const KEEP_FIXED_MS = 90 * DAY;
const RANK = { info: 0, low: 1, medium: 2, high: 3, critical: 4 };
const httpError = (status, message) => Object.assign(new Error(message), { status });

const PARTS = [
  { id: 'npm', label: 'npm packages', run: packages.npm },
  { id: 'os', label: 'Ubuntu packages', run: packages.ubuntu },
  { id: 'ports', label: 'Open ports', run: host.ports },
  { id: 'config', label: 'Server settings', run: host.configChecks },
  { id: 'node', label: 'Node.js', run: host.node },
  { id: 'web', label: 'Websites (TLS + headers)', run: web.web },
];

let running = null; // { scanId, part, startedAt } while a scan runs

/**
 * Save one part's findings and work out what's new / fixed.
 * @returns {{ total, newHigh: object[] }}
 */
async function saveFindings(category, list, scanId, now) {
  const col = store.vulnFindings();
  const keys = list.map((f) => f.key);
  const existing = new Map((await col.find({ _id: { $in: keys } }, { projection: { status: 1, accepted: 1 } }).toArray()).map((d) => [d._id, d]));
  const newHigh = [];
  const ops = list.map((f) => {
    const { key, ...rest } = f;
    const was = existing.get(key);
    const acceptedStill = was?.status === 'accepted' && (!was.accepted?.until || new Date(was.accepted.until) > now);
    const status = acceptedStill ? 'accepted' : 'open';
    if ((!was || was.status === 'fixed') && RANK[f.severity] >= RANK.high) newHigh.push(f);
    return {
      updateOne: {
        filter: { _id: key },
        update: {
          $set: { ...rest, sev: RANK[f.severity] ?? 2, status, lastSeen: now, lastScanId: scanId },
          $setOnInsert: { firstSeen: now },
          $unset: { fixedAt: '', expireAt: '', ...(acceptedStill ? {} : { accepted: '' }) },
        },
        upsert: true,
      },
    };
  });
  if (ops.length) await col.bulkWrite(ops, { ordered: false });
  // Not seen any more in this part → fixed.
  await col.updateMany(
    { category, _id: { $nin: keys }, status: { $in: ['open', 'accepted'] } },
    { $set: { status: 'fixed', fixedAt: now, expireAt: new Date(now.getTime() + KEEP_FIXED_MS) }, $unset: { accepted: '' } },
  );
  return { total: list.length, newHigh };
}

/**
 * Run a full scan.
 * @param {{ by: string, trigger: 'manual'|'schedule'|'workflow' }} opts
 * @returns {Promise<object>} the finished scan document
 */
async function scan({ by = 'schedule', trigger = 'schedule' } = {}) {
  if (running) throw httpError(409, 'A scan is already running.');
  const now = new Date();
  const doc = { startedAt: now, by, trigger, status: 'running', parts: {} };
  const { insertedId } = await store.vulnScans().insertOne(doc);
  running = { scanId: insertedId, part: null, startedAt: now };
  const newHigh = [];
  try {
    for (const p of PARTS) {
      running.part = p.label;
      const t0 = Date.now();
      let r;
      try {
        r = await p.run();
      } catch (err) {
        r = { ok: false, note: err.message, findings: [] };
        log.warn(`Vuln scan part ${p.id} failed: ${err.message}`);
      }
      let saved = { total: 0, newHigh: [] };
      if (r.ok) saved = await saveFindings(p.id, r.findings, insertedId, new Date());
      newHigh.push(...saved.newHigh);
      doc.parts[p.id] = { label: p.label, ok: Boolean(r.ok), unavailable: Boolean(r.unavailable), note: r.note || '', findings: saved.total, ms: Date.now() - t0 };
      // Memory after each part — PM2 restarts Behemoth past 200 MB, so a
      // part that grows too big shows up here first.
      log.info(`Vuln scan part ${p.id}: ${saved.total} finding(s), ${Math.round((Date.now() - t0) / 1000)} s, heap ${Math.round(process.memoryUsage().heapUsed / 1e6)} MB, rss ${Math.round(process.memoryUsage().rss / 1e6)} MB`);
      await store.vulnScans().updateOne({ _id: insertedId }, { $set: { [`parts.${p.id}`]: doc.parts[p.id] } });
    }
    const counts = await countOpen();
    Object.assign(doc, { status: 'done', finishedAt: new Date(), counts, newHigh: newHigh.length });
    await store.vulnScans().updateOne({ _id: insertedId }, { $set: { status: 'done', finishedAt: doc.finishedAt, counts, newHigh: newHigh.length } });
    if (newHigh.length) await raise(newHigh);
    require('../bus').publish('vuln.scan.done', { status: 'done', newHigh: newHigh.length, ...counts, by });
    log.info(`Vuln scan done: ${JSON.stringify(counts)} open, ${newHigh.length} new high/critical`);
    return { _id: insertedId, ...doc };
  } catch (err) {
    await store.vulnScans().updateOne({ _id: insertedId }, { $set: { status: 'failed', finishedAt: new Date(), error: err.message } });
    throw err;
  } finally {
    running = null;
  }
}

/** New high / critical findings → one SOC event (rule vuln.new_findings). */
async function raise(list) {
  const engine = require('../engine'); // lazy: engine → alerts → incidents
  const worst = list.reduce((a, f) => (RANK[f.severity] > RANK[a] ? f.severity : a), 'high');
  const sample = list
    .sort((a, b) => RANK[b.severity] - RANK[a.severity])
    .slice(0, 5)
    .map((f) => f.title);
  await engine.ingest([
    normalize.make({
      source: 'host',
      type: 'vuln.scan.new_findings',
      severity: worst,
      message: `Vulnerability scan found ${list.length} new high/critical issue(s): ${sample.join(' · ')}`.slice(0, 480),
      fields: { count: list.length, findings: list.slice(0, 20).map((f) => ({ key: f.key, title: f.title, severity: f.severity })) },
    }),
  ]);
}

async function countOpen() {
  const rows = await store
    .vulnFindings()
    .aggregate([{ $match: { status: 'open' } }, { $group: { _id: '$severity', n: { $sum: 1 } } }])
    .toArray();
  const counts = { critical: 0, high: 0, medium: 0, low: 0, info: 0 };
  for (const r of rows) counts[r._id] = r.n;
  return counts;
}

// -----------------------------------------------------------------------------
// For the tab
// -----------------------------------------------------------------------------
async function overview() {
  const [last, scans, counts, byCategory, accepted] = await Promise.all([
    store.vulnScans().findOne({ status: { $ne: 'running' } }, { sort: { startedAt: -1 } }),
    store.vulnScans().find({}, { projection: { parts: 0 } }).sort({ startedAt: -1 }).limit(20).toArray(),
    countOpen(),
    store
      .vulnFindings()
      .aggregate([{ $match: { status: 'open' } }, { $group: { _id: '$category', n: { $sum: 1 } } }])
      .toArray(),
    store.vulnFindings().countDocuments({ status: 'accepted' }),
  ]);
  return {
    running: running ? { part: running.part, startedAt: running.startedAt } : null,
    last,
    scans,
    counts,
    byCategory: Object.fromEntries(byCategory.map((r) => [r._id, r.n])),
    accepted,
    parts: PARTS.map((p) => ({ id: p.id, label: p.label })),
    everyHours: config.vuln.everyHours,
    nextAt: config.vuln.everyHours && last ? new Date(last.startedAt.getTime() + config.vuln.everyHours * 3600 * 1000) : null,
  };
}

const escapeRe = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

async function findings({ status = 'open', severity, category, q, limit = 500 } = {}) {
  const f = {};
  if (['open', 'fixed', 'accepted'].includes(status)) f.status = status;
  if (severity && RANK[severity] != null) f.sev = { $gte: RANK[severity] };
  if (category && PARTS.some((p) => p.id === category)) f.category = category;
  if (q) {
    const re = new RegExp(escapeRe(String(q).slice(0, 100)), 'i');
    f.$or = [{ title: re }, { package: re }, { vulnId: re }, { aliases: re }];
  }
  return store
    .vulnFindings()
    .find(f, { projection: { details: 0 } })
    .sort({ sev: -1, category: 1, title: 1 })
    .limit(Math.max(1, Math.min(Number(limit) || 500, 2000)))
    .toArray();
}

async function finding(id) {
  const f = await store.vulnFindings().findOne({ _id: String(id) });
  if (!f) throw httpError(404, 'Finding not found.');
  return f;
}

/**
 * Accept the risk (or undo it).
 * @param {string} id
 * @param {{ status: 'accepted'|'open', reason?: string, days?: number }} change
 */
async function setStatus(id, { status, reason, days }, by) {
  const f = await finding(id);
  if (f.status === 'fixed') throw httpError(400, 'That one is already fixed.');
  if (status === 'accepted') {
    const why = String(reason || '').trim().slice(0, 300);
    if (!why) throw httpError(400, 'Say why it is acceptable (shown to everyone).');
    const d = Number(days) || 0;
    const until = d > 0 ? new Date(Date.now() + Math.min(d, 365) * DAY) : null;
    await store.vulnFindings().updateOne({ _id: f._id }, { $set: { status: 'accepted', accepted: { by, at: new Date(), reason: why, until } } });
  } else if (status === 'open') {
    await store.vulnFindings().updateOne({ _id: f._id }, { $set: { status: 'open' }, $unset: { accepted: '' } });
  } else {
    throw httpError(400, 'Status must be accepted or open.');
  }
  return finding(id);
}

// -----------------------------------------------------------------------------
// Schedule
// -----------------------------------------------------------------------------
async function tick() {
  if (!config.vuln.everyHours || running) return;
  const last = await store.vulnScans().findOne({}, { sort: { startedAt: -1 } });
  if (last && Date.now() - last.startedAt.getTime() < config.vuln.everyHours * 3600 * 1000) return;
  scan({ by: 'schedule', trigger: 'schedule' }).catch((err) => log.warn(`Scheduled vuln scan failed: ${err.message}`));
}

function start() {
  // A scan left "running" by a restart never finishes — mark it.
  store
    .vulnScans()
    .updateMany({ status: 'running' }, { $set: { status: 'failed', error: 'Behemoth restarted during the scan.' } })
    .catch(() => {});
  // First check 2 minutes after start-up (let everything settle), then every 10 minutes.
  setTimeout(() => tick().catch(() => {}), 2 * 60 * 1000).unref();
  setInterval(() => tick().catch(() => {}), 10 * 60 * 1000).unref();
}

module.exports = { scan, overview, findings, finding, setStatus, start, isRunning: () => Boolean(running), PARTS };
