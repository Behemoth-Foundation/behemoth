/**
 * =============================================================================
 * routes/soc.js — The SOC API (Security window → Dashboard, Alerts,
 *                 Incidents, Events, Blocks, Rules)
 * =============================================================================
 *   GET    /api/soc/overview              the dashboard
 *   GET    /api/soc/honeypot?days=        honeypot intel: hits, top attackers,
 *                                         most-probed decoys, canary triggers
 *   GET    /api/soc/notifications?since=  badge count + new high/critical alerts
 *   GET    /api/soc/events                filter: source type ip user severity q from to before limit
 *   GET    /api/soc/ip/:ip                everything about one address
 *   GET    /api/soc/ip/:ip/abuse          AbuseIPDB reputation (?refresh=1 skips the cache)
 *                                         + suggested report categories + quota left
 *   POST   /api/soc/ip/:ip/abuse/report   { categories: [], comment }  report it   (not viewers) STEP-UP
 *   GET    /api/soc/vuln                  Vuln Scan: last scan, counts, history, running?
 *   POST   /api/soc/vuln/scan             start a scan now (answers at once)   (not viewers)
 *   GET    /api/soc/vuln/findings         ?status=open|accepted|fixed|all &severity &category &q
 *   GET    /api/soc/vuln/findings/:id     one finding with its full details
 *   PATCH  /api/soc/vuln/findings/:id     { status: accepted|open, reason, days }   (not viewers)
 *   GET    /api/soc/playbooks             all playbooks (no text) + step counts
 *   GET    /api/soc/playbooks/:id         one, with its Markdown + checklist steps
 *   GET    /api/soc/playbooks/:id/versions  who saved which version
 *   POST   /api/soc/playbooks             { title, summary, markdown, rules, enabled }  ADMIN
 *   PUT    /api/soc/playbooks/:id         same + baseVersion (409 if someone saved since) ADMIN
 *   DELETE /api/soc/playbooks/:id                                             ADMIN
 *   POST   /api/soc/incidents/:id/playbooks          { playbookId } attach  (not viewers)
 *   DELETE /api/soc/incidents/:id/playbooks/:pbId    detach                 (not viewers)
 *   PATCH  /api/soc/incidents/:id/playbooks/:pbId/steps/:i  { done }       (not viewers)
 *   GET    /api/soc/workflows/catalog     triggers, filter comparisons, actions (the builder's forms)
 *   GET    /api/soc/workflows             all automations
 *   GET    /api/soc/workflows/runs        ?workflowId &status &limit — the run log
 *   GET    /api/soc/workflows/:id
 *   POST   /api/soc/workflows             create                          ADMIN + STEP-UP
 *   PUT    /api/soc/workflows/:id         save (+ baseVersion)            ADMIN + STEP-UP
 *   PATCH  /api/soc/workflows/:id         { enabled }                     ADMIN + STEP-UP
 *   DELETE /api/soc/workflows/:id                                         ADMIN + STEP-UP
 *   POST   /api/soc/workflows/test        { workflow } dry run with the latest real event   ADMIN
 *   POST   /api/soc/workflows/:id/run     run it now for real (latest event)               ADMIN + STEP-UP
 *   GET    /api/soc/alerts                ?status=open|new|acknowledged|closed|all &severity &rule &ip
 *   GET    /api/soc/alerts/:id            one alert + its events
 *   PATCH  /api/soc/alerts                { ids: [], status, reason }       (not viewers)
 *   POST   /api/soc/alerts/:id/incident   { incidentId? } → put it in an incident (not viewers)
 *   GET    /api/soc/incidents             ?status=open|closed|all|<status>
 *   POST   /api/soc/incidents             { title, severity, alertIds }    (not viewers)
 *   GET    /api/soc/incidents/:id         + alerts, blocks, timeline
 *   PATCH  /api/soc/incidents/:id         { status, assignee, severity, title, note } (not viewers)
 *   POST   /api/soc/incidents/:id/notes   { text }                          (not viewers)
 *   GET    /api/soc/people                who incidents can be assigned to
 *   GET    /api/soc/blocks                what's blocked now (app list + UFW + SOC)
 *   GET    /api/soc/blocks/check?ip=      can this be blocked? (the reason if not)
 *   POST   /api/soc/blocks                { ip, targets, hours, reason, incidentId, force }  STEP-UP
 *                                         (force = block despite a recent sign-in from it)
 *   DELETE /api/soc/blocks/:ip?targets=   unblock                                       STEP-UP
 *   GET    /api/soc/rules                 rules + settings + alerts in 7 days
 *   PATCH  /api/soc/rules/:id             { enabled, params }               ADMIN + STEP-UP
 *
 * Viewers (read-only console accounts) can read everything and change
 * nothing. Triage (acknowledge, notes, assign) needs a non-viewer account;
 * anything that changes the server or the rules needs a fresh 2FA code.
 * =============================================================================
 */

const express = require('express');
const config = require('../config/env');
const db = require('../config/db');
const { requireStepUp, requireAdmin } = require('../middleware/auth');
const audit = require('../utils/audit');
const store = require('../soc/store');
const engine = require('../soc/engine');
const alerts = require('../soc/alerts');
const incidents = require('../soc/incidents');
const response = require('../soc/response');
const queries = require('../soc/queries');
const collector = require('../soc/collector');
const checks = require('../soc/checks');
const abuseipdb = require('../soc/abuseipdb');
const vuln = require('../soc/vuln');
const playbooks = require('../soc/playbooks');
const workflows = require('../soc/workflows/engine');
const catalog = require('../soc/workflows/catalog');

const router = express.Router();
const who = (req) => req.session.user.username;

// Triage needs a non-viewer account (no 2FA code — it doesn't change the server).
function requireWriter(req, res, next) {
  if (req.session?.user?.role === 'viewer') return res.status(403).json({ error: 'Your console account is read-only (viewer).', code: 'READ_ONLY' });
  return next();
}

// When SOC_ENABLED=false everything answers "off" instead of 404s.
router.use((req, res, next) => (config.soc.enabled ? next() : res.status(503).json({ error: 'The SOC is switched off (SOC_ENABLED=false in server/.env).', code: 'SOC_OFF' })));

const wrap = (fn) => (req, res, next) => Promise.resolve(fn(req, res)).catch((err) => (err.status ? res.status(err.status).json({ error: err.message }) : next(err)));

// -----------------------------------------------------------------------------
// Dashboard + notifications
// -----------------------------------------------------------------------------
router.get(
  '/overview',
  wrap(async (_req, res) => {
    res.json(await queries.overview({ collector: collector.status(), checks: checks.results(), engineSeen: engine.seen() }));
  }),
);

router.get(
  '/honeypot',
  wrap(async (req, res) => {
    const days = Math.min(30, Math.max(1, Number(req.query.days) || 7));
    res.json(await queries.honeypot({ days }));
  }),
);

router.get(
  '/notifications',
  wrap(async (req, res) => {
    const since = new Date(Number(req.query.since) || Date.now());
    const [openHigh, fresh, auto] = await Promise.all([
      store.alerts().countDocuments({ status: 'new', severity: { $in: ['high', 'critical'] } }),
      store
        .alerts()
        .find({ severity: { $in: ['high', 'critical'] }, createdAt: { $gt: since }, muted: { $ne: true } }, { projection: { title: 1, message: 1, severity: 1, entity: 1, createdAt: 1, incidentId: 1 } })
        .sort({ createdAt: -1 })
        .limit(5)
        .toArray(),
      // "Show a console notification" steps of automations (kind: 'workflow').
      catalog
        .notifications()
        .find({ t: { $gt: since } })
        .sort({ t: -1 })
        .limit(5)
        .toArray(),
    ]);
    res.json({ now: Date.now(), openHigh, fresh: [...auto.map((n) => ({ ...n, createdAt: n.t })), ...fresh] });
  }),
);

// -----------------------------------------------------------------------------
// Events + one IP
// -----------------------------------------------------------------------------
router.get(
  '/events',
  wrap(async (req, res) => res.json(await queries.events(req.query))),
);
router.get(
  '/ip/:ip',
  wrap(async (req, res) => {
    const info = await queries.ip(req.params.ip);
    const r = await response.refusal(info.ip, { byIp: req.ip });
    info.blockRefusal = r.reason;
    info.blockRefusalSoft = r.soft;
    res.json(info);
  }),
);

// AbuseIPDB: look-ups are open to everyone (viewers too — reading only,
// cached for ABUSEIPDB_CACHE_HOURS); a report publishes something about the
// address to the world, so it needs a writer AND a fresh 2FA code.
router.get(
  '/ip/:ip/abuse',
  wrap(async (req, res) => {
    const info = await abuseipdb.lookup(req.params.ip, { refresh: req.query.refresh === '1' }).catch((err) => {
      // "not set up" / out of quota still returns the panel's data, with the reason.
      if (err.code === 'ABUSEIPDB_OFF' || err.code === 'ABUSEIPDB_LIMIT' || err.status === 502) return { ip: req.params.ip, error: err.message, check: null, reports: [] };
      throw err;
    });
    const rules = await store.alerts().distinct('rule', { 'entity.value': info.ip });
    res.json({ ...info, suggested: abuseipdb.suggestCategories(rules), categories: abuseipdb.CATEGORIES, status: abuseipdb.status() });
  }),
);
router.post(
  '/ip/:ip/abuse/report',
  requireWriter,
  requireStepUp,
  wrap(async (req, res) => {
    const r = await abuseipdb.report({ ip: req.params.ip, categories: req.body?.categories, comment: req.body?.comment, by: who(req) });
    audit.event('console.soc.abuse_report', req, { target: r.ip, message: `reported to AbuseIPDB (categories ${r.report.categories.join(',')}) → score ${r.score ?? '?'}` });
    res.json(r);
  }),
);

// -----------------------------------------------------------------------------
// Vuln Scan. Starting a scan only READS the server (and sends package names
// + versions to OSV.dev), so no 2FA code — but not for viewers. Accepting a
// risk is a decision others rely on: writers only, audited, reason required.
// -----------------------------------------------------------------------------
router.get(
  '/vuln',
  wrap(async (_req, res) => res.json(await vuln.overview())),
);
router.post(
  '/vuln/scan',
  requireWriter,
  wrap(async (req, res) => {
    if (vuln.isRunning()) return res.status(409).json({ error: 'A scan is already running.' });
    // Runs in the background (a minute or two); the tab polls /vuln.
    vuln.scan({ by: who(req), trigger: 'manual' }).catch(() => {});
    audit.event('console.soc.vuln_scan', req, { message: 'vulnerability scan started' });
    return res.status(202).json({ started: true });
  }),
);
router.get(
  '/vuln/findings',
  wrap(async (req, res) => res.json({ findings: await vuln.findings(req.query) })),
);
router.get(
  '/vuln/findings/:id',
  wrap(async (req, res) => res.json(await vuln.finding(req.params.id))),
);
router.patch(
  '/vuln/findings/:id',
  requireWriter,
  wrap(async (req, res) => {
    const f = await vuln.setStatus(req.params.id, req.body || {}, who(req));
    audit.event('console.soc.vuln_accept', req, { target: f._id.slice(0, 200), message: f.status === 'accepted' ? `risk accepted: ${f.accepted.reason}` : 'acceptance withdrawn' });
    res.json(f);
  }),
);

// -----------------------------------------------------------------------------
// Playbooks. Everyone reads; only admins write (no 2FA code: a playbook is
// text — it changes nothing on the server by itself). Checklists on
// incidents are triage like notes: any non-viewer.
// -----------------------------------------------------------------------------
router.get(
  '/playbooks',
  wrap(async (_req, res) => res.json({ playbooks: await playbooks.list() })),
);
router.get(
  '/playbooks/:id',
  wrap(async (req, res) => res.json(await playbooks.get(req.params.id))),
);
router.get(
  '/playbooks/:id/versions',
  wrap(async (req, res) => res.json({ versions: await playbooks.versions(req.params.id) })),
);
router.post(
  '/playbooks',
  requireAdmin,
  wrap(async (req, res) => {
    const pb = await playbooks.create(req.body || {}, who(req));
    audit.event('console.soc.playbook_changed', req, { target: String(pb._id), message: `created playbook "${pb.title}"` });
    res.json(pb);
  }),
);
router.put(
  '/playbooks/:id',
  requireAdmin,
  wrap(async (req, res) => {
    try {
      const pb = await playbooks.update(req.params.id, req.body || {}, who(req));
      audit.event('console.soc.playbook_changed', req, { target: String(pb._id), message: `saved playbook "${pb.title}" v${pb.version}` });
      return res.json(pb);
    } catch (err) {
      if (err.code === 'CONFLICT') return res.status(409).json({ error: err.message, code: 'CONFLICT' });
      throw err;
    }
  }),
);
router.delete(
  '/playbooks/:id',
  requireAdmin,
  wrap(async (req, res) => {
    const pb = await playbooks.remove(req.params.id);
    audit.event('console.soc.playbook_changed', req, { target: String(pb._id), message: `deleted playbook "${pb.title}"` });
    res.json({ deleted: true });
  }),
);
router.post(
  '/incidents/:id/playbooks',
  requireWriter,
  wrap(async (req, res) => {
    const added = await playbooks.attach(req.params.id, req.body?.playbookId, who(req));
    if (!added) return res.status(409).json({ error: 'That playbook is already on this incident.' });
    return res.json(await incidents.get(req.params.id));
  }),
);
router.delete(
  '/incidents/:id/playbooks/:pbId',
  requireWriter,
  wrap(async (req, res) => {
    await playbooks.detach(req.params.id, req.params.pbId, who(req));
    res.json(await incidents.get(req.params.id));
  }),
);
router.patch(
  '/incidents/:id/playbooks/:pbId/steps/:i',
  requireWriter,
  wrap(async (req, res) => {
    await playbooks.setStep(req.params.id, req.params.pbId, req.params.i, req.body?.done === true, who(req));
    res.json(await incidents.get(req.params.id));
  }),
);

// -----------------------------------------------------------------------------
// Automations. Everyone can see them and their runs; only admins change
// them — with a fresh 2FA code, because a saved automation can block
// addresses and report them by itself from then on.
// -----------------------------------------------------------------------------
router.get(
  '/workflows/catalog',
  wrap(async (_req, res) => res.json(catalog.describe())),
);
router.get(
  '/workflows',
  wrap(async (_req, res) => res.json({ workflows: await workflows.list() })),
);
router.get(
  '/workflows/runs',
  wrap(async (req, res) => res.json({ runs: await workflows.listRuns(req.query) })),
);
router.post(
  '/workflows/test',
  requireAdmin,
  wrap(async (req, res) => {
    const wf = workflows.clean(req.body?.workflow || {});
    const ctx = await workflows.sampleCtx(wf.trigger.type, who(req));
    res.json(await workflows.run(wf, { trigger: wf.trigger.type, ...ctx }, { dryRun: true, by: who(req) }));
  }),
);
router.get(
  '/workflows/:id',
  wrap(async (req, res) => res.json(await workflows.get(req.params.id))),
);
router.post(
  '/workflows',
  requireAdmin,
  requireStepUp,
  wrap(async (req, res) => {
    const wf = await workflows.create(req.body || {}, who(req));
    audit.event('console.soc.workflow_changed', req, { target: String(wf._id), message: `created automation "${wf.name}" (${wf.trigger.type} → ${wf.steps.map((s) => s.type).join(', ')})` });
    res.json(wf);
  }),
);
router.put(
  '/workflows/:id',
  requireAdmin,
  requireStepUp,
  wrap(async (req, res) => {
    try {
      const wf = await workflows.update(req.params.id, req.body || {}, who(req));
      audit.event('console.soc.workflow_changed', req, { target: String(wf._id), message: `saved automation "${wf.name}" v${wf.version} (${wf.trigger.type} → ${wf.steps.map((s) => s.type).join(', ')})` });
      return res.json(wf);
    } catch (err) {
      if (err.code === 'CONFLICT') return res.status(409).json({ error: err.message, code: 'CONFLICT' });
      throw err;
    }
  }),
);
router.patch(
  '/workflows/:id',
  requireAdmin,
  requireStepUp,
  wrap(async (req, res) => {
    const wf = await workflows.setEnabled(req.params.id, req.body?.enabled === true, who(req));
    audit.event('console.soc.workflow_changed', req, { target: String(wf._id), message: `automation "${wf.name}" switched ${wf.enabled ? 'ON' : 'OFF'}` });
    res.json(wf);
  }),
);
router.delete(
  '/workflows/:id',
  requireAdmin,
  requireStepUp,
  wrap(async (req, res) => {
    const wf = await workflows.remove(req.params.id);
    audit.event('console.soc.workflow_changed', req, { target: String(wf._id), message: `deleted automation "${wf.name}"` });
    res.json({ deleted: true });
  }),
);
router.post(
  '/workflows/:id/run',
  requireAdmin,
  requireStepUp,
  wrap(async (req, res) => {
    const wf = await workflows.get(req.params.id);
    const ctx = await workflows.sampleCtx(wf.trigger.type, who(req));
    audit.event('console.soc.workflow_run', req, { target: String(wf._id), message: `ran automation "${wf.name}" by hand` });
    res.json(await workflows.run(wf, { trigger: wf.trigger.type, ...ctx, by: who(req) }, { by: who(req), force: true }));
  }),
);

// -----------------------------------------------------------------------------
// Alerts
// -----------------------------------------------------------------------------
router.get(
  '/alerts',
  wrap(async (req, res) => res.json({ alerts: await alerts.list(req.query) })),
);
router.get(
  '/alerts/:id',
  wrap(async (req, res) => res.json(await alerts.get(req.params.id))),
);
router.patch(
  '/alerts',
  requireWriter,
  wrap(async (req, res) => {
    const ids = Array.isArray(req.body?.ids) ? req.body.ids.slice(0, 500) : [];
    if (!ids.length) return res.status(400).json({ error: 'No alerts chosen.' });
    const list = await alerts.setStatus(ids, req.body, who(req));
    audit.event('console.soc.triage', req, { message: `${ids.length} alert(s) → ${req.body.status}${req.body.reason ? ` (${String(req.body.reason).slice(0, 100)})` : ''}` });
    return res.json({ alerts: list });
  }),
);
router.post(
  '/alerts/:id/incident',
  requireWriter,
  wrap(async (req, res) => {
    const a = await alerts.get(req.params.id);
    const inc = await incidents.attachAlert(a, { by: who(req), incidentId: req.body?.incidentId });
    audit.event('console.soc.triage', req, { message: `alert "${a.title}" → incident INC-${inc.number}` });
    res.json({ incident: inc });
  }),
);

// -----------------------------------------------------------------------------
// Incidents
// -----------------------------------------------------------------------------
router.get(
  '/incidents',
  wrap(async (req, res) => res.json({ incidents: await incidents.list(req.query) })),
);
router.post(
  '/incidents',
  requireWriter,
  wrap(async (req, res) => {
    const inc = await incidents.create(req.body || {}, who(req));
    audit.event('console.soc.triage', req, { message: `opened incident INC-${inc.number}: ${inc.title}` });
    res.json(inc);
  }),
);
router.get(
  '/incidents/:id',
  wrap(async (req, res) => res.json(await incidents.get(req.params.id))),
);
router.patch(
  '/incidents/:id',
  requireWriter,
  wrap(async (req, res) => {
    const inc = await incidents.update(req.params.id, req.body || {}, who(req));
    audit.event('console.soc.triage', req, { message: `incident INC-${inc.number} updated (${Object.keys(req.body || {}).join(', ')})` });
    res.json(inc);
  }),
);
router.post(
  '/incidents/:id/notes',
  requireWriter,
  wrap(async (req, res) => res.json(await incidents.addNote(req.params.id, req.body?.text, who(req)))),
);
router.get(
  '/people',
  wrap(async (_req, res) => {
    const consoleUsers = await db
      .getClient()
      .db()
      .collection('consoleUsers')
      .find({ active: { $ne: false }, role: { $ne: 'viewer' } }, { projection: { username: 1 } })
      .toArray();
    res.json({ people: [...new Set(consoleUsers.map((u) => u.username))].sort() });
  }),
);

// -----------------------------------------------------------------------------
// Blocks
// -----------------------------------------------------------------------------
router.get(
  '/blocks',
  wrap(async (_req, res) => res.json({ ...(await response.current()), autoBlock: { on: config.soc.autoBlock, hours: config.soc.autoBlockHours, maxPerHour: config.soc.autoBlockMaxPerHour } })),
);
router.get(
  '/blocks/check',
  wrap(async (req, res) => res.json({ ip: req.query.ip, ...(await response.refusal(String(req.query.ip || ''), { byIp: req.ip })) })),
);
router.post(
  '/blocks',
  requireStepUp,
  wrap(async (req, res) => {
    const b = req.body || {};
    const action = await response.block({ ip: b.ip, targets: b.targets, hours: b.hours, reason: b.reason, by: who(req), incidentId: b.incidentId, req, force: b.force === true });
    res.json(action);
  }),
);
router.delete(
  '/blocks/:ip',
  requireStepUp,
  wrap(async (req, res) => {
    const targets = String(req.query.targets || 'app,ufw')
      .split(',')
      .filter((t) => t === 'app' || t === 'ufw');
    res.json(await response.unblock({ ip: req.params.ip, targets, by: who(req), req, note: req.query.note ? String(req.query.note).slice(0, 200) : undefined }));
  }),
);

// Does any app send honeypot events? (The Honeypot tab only shows if so.)
router.get(
  '/honeypot/seen',
  wrap(async (_req, res) => res.json({ seen: Boolean(await store.events().findOne({ type: { $in: ['app.http.honeypot_hit', 'app.http.honeypot_canary'] } }, { projection: { _id: 1 } })) })),
);

// -----------------------------------------------------------------------------
// Log sources (soc/syslog.js): who may send syslog / CEF to Behemoth
// -----------------------------------------------------------------------------
router.get('/log-sources', wrap(async (_req, res) => res.json(await require('../soc/syslog').overview())));
router.post(
  '/log-sources',
  requireAdmin,
  requireStepUp,
  wrap(async (req, res) => {
    const out = await require('../soc/syslog').add(req.body || {}, who(req));
    audit.event('console.soc.log_source', req, { target: out.name, message: out.auditNote });
    res.json(out);
  }),
);
router.delete(
  '/log-sources/:id',
  requireAdmin,
  requireStepUp,
  wrap(async (req, res) => {
    const out = await require('../soc/syslog').remove(req.params.id);
    audit.event('console.soc.log_source', req, { target: out.name, message: out.auditNote });
    res.json(out);
  }),
);

// -----------------------------------------------------------------------------
// Rules
// -----------------------------------------------------------------------------
router.get(
  '/rules',
  wrap(async (_req, res) => {
    const stats = await store
      .alerts()
      .aggregate([{ $match: { lastSeen: { $gte: new Date(Date.now() - 7 * 24 * 3600 * 1000) } } }, { $group: { _id: '$rule', alerts: { $sum: 1 }, hits: { $sum: '$count' }, last: { $max: '$lastSeen' } } }])
      .toArray();
    const byRule = Object.fromEntries(stats.map((s) => [s._id, s]));
    res.json({ rules: engine.listRules().map((r) => ({ ...r, stats: byRule[r.id] || { alerts: 0, hits: 0, last: null } })), autoBlock: config.soc.autoBlock });
  }),
);
router.patch(
  '/rules/:id',
  requireAdmin,
  requireStepUp,
  wrap(async (req, res) => {
    const s = await engine.updateRule(req.params.id, req.body || {});
    audit.event('console.soc.rule_changed', req, { target: req.params.id, message: `${s.enabled ? 'on' : 'OFF'} · ${JSON.stringify(s.params)}` });
    res.json(s);
  }),
);

module.exports = router;
