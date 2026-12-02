/**
 * =============================================================================
 * routes/uptime.js — The Uptime app (uptime/index.js)
 * =============================================================================
 *   GET    /api/uptime?site=           every monitor + state + uptime % (24 h / 7 d / 30 d);
 *                                      site=<id> → only that site's
 *   GET    /api/uptime/:id?hours=24    one monitor: response-time points, outages, last checks
 *   POST   /api/uptime                 { name, url, method, expect, keyword, everySec,
 *                                        timeoutMs, domain, enabled }            ADMIN
 *   PUT    /api/uptime/:id             same                                      ADMIN
 *   DELETE /api/uptime/:id                                                       ADMIN
 *   POST   /api/uptime/:id/check       check it right now                        (not viewers)
 *   POST   /api/uptime/site-defaults/:siteId  give a site its default check back
 *                                      (after it was deleted)                    ADMIN
 * Monitors take an optional siteId (the site they watch). Each site gets a
 * default monitor by itself (uptime/index.js syncSites).
 *
 * Monitors only READ websites, so no 2FA code — but only admins decide what
 * is watched (and what raises alerts). Every change is audited.
 * =============================================================================
 */

const express = require('express');
const config = require('../config/env');
const { requireAdmin } = require('../middleware/auth');
const audit = require('../utils/audit');
const uptime = require('../uptime');

const router = express.Router();
const who = (req) => req.session.user.username;
const wrap = (fn) => (req, res, next) => Promise.resolve(fn(req, res)).catch((err) => (err.status ? res.status(err.status).json({ error: err.message }) : next(err)));

router.use((req, res, next) => (config.uptime.enabled ? next() : res.status(503).json({ error: 'The uptime monitor is switched off (UPTIME_ENABLED=false in server/.env).', code: 'UPTIME_OFF' })));

router.get(
  '/',
  wrap(async (req, res) => res.json({ monitors: await uptime.summary({ site: req.query.site || '' }), settings: { failThreshold: config.uptime.failThreshold, certWarnDays: config.uptime.certWarnDays, domainWarnDays: config.uptime.domainWarnDays } })),
);
router.post(
  '/site-defaults/:siteId',
  requireAdmin,
  wrap(async (req, res) => {
    const r = await uptime.restoreSiteDefault(req.params.siteId);
    audit.event('console.uptime.changed', req, { target: r.name, message: `turned the default uptime check back on for ${r.name}` });
    res.json(r);
  }),
);
// ---- Public status pages (status/index.js, Phase 17) — BEFORE '/:id' --------------
const status = require('../status');
const { requireStepUp } = require('../middleware/auth');
const changed = (req, target, message) => audit.event('console.uptime.changed', req, { target, message });
router.get('/status-pages', wrap(async (req, res) => res.json({ pages: await status.list(), dir: status.statusDir() })));
router.get('/status-pages/:id', wrap(async (req, res) => res.json(await status.get(req.params.id))));
router.get('/status-pages/:id/preview', requireAdmin, wrap(async (req, res) => res.json(await status.preview(req.params.id))));
// The preview frame's files (status.json + logo) — admins only, same data as published.
router.get(
  '/status-pages/:id/files/:name',
  requireAdmin,
  wrap(async (req, res) => {
    const f = await status.previewFile(req.params.id, req.params.name);
    res.type(f.type).send(f.body);
  }),
);
router.post(
  '/status-pages',
  requireAdmin,
  requireStepUp,
  wrap(async (req, res) => {
    const p = await status.create(req.body || {}, who(req));
    changed(req, p.slug, `made status page "${p.title}"`);
    res.json(p);
  }),
);
router.put(
  '/status-pages/:id',
  requireAdmin,
  requireStepUp,
  wrap(async (req, res) => {
    const p = await status.update(req.params.id, req.body || {}, who(req));
    changed(req, p.slug, `changed status page "${p.title}"`);
    res.json(p);
  }),
);
router.delete(
  '/status-pages/:id',
  requireAdmin,
  requireStepUp,
  wrap(async (req, res) => {
    const r = await status.remove(req.params.id);
    changed(req, req.params.id, `deleted status page "${r.title}"`);
    res.json(r);
  }),
);
// Publishing on its domain = Phase 16 hosting (a static site in the page's
// folder): the exact file first, then the server code (root helper) — or
// Caddy in Docker.
const hosting = require('../sites/hosting');
router.get('/status-pages/:id/publish/preview', requireAdmin, wrap(async (req, res) => res.json(await hosting.preview(req.params.id, 'status'))));
router.post(
  '/status-pages/:id/publish',
  requireAdmin,
  requireStepUp,
  wrap(async (req, res) => {
    const r = await hosting.apply(req.params.id, { code: req.body?.code, cert: req.body?.cert }, who(req), 'status');
    audit.event('console.site.hosting', req, { target: req.params.id, message: `status page published (${r.auditNote})` });
    res.json(r);
  }),
);
router.post(
  '/status-pages/:id/unpublish',
  requireAdmin,
  requireStepUp,
  wrap(async (req, res) => {
    const r = await hosting.remove(req.params.id, { code: req.body?.code }, who(req), 'status');
    audit.event('console.site.hosting', req, { target: req.params.id, message: 'status page unpublished' });
    res.json(r);
  }),
);
// The Cloudflare tunnel (status/tunnel.js) — reaches ONLY the status files.
const tunnel = require('../status/tunnel');
router.get('/status-tunnel', requireAdmin, wrap(async (req, res) => res.json(await tunnel.state())));
router.post(
  '/status-tunnel/start',
  requireAdmin,
  requireStepUp,
  wrap(async (req, res) => {
    const r = await tunnel.start(req.body || {}, who(req));
    changed(req, 'tunnel', r.auditNote);
    res.json(r);
  }),
);
router.post(
  '/status-tunnel/stop',
  requireAdmin,
  requireStepUp,
  wrap(async (req, res) => {
    const r = await tunnel.stop(req.body || {}, who(req));
    changed(req, 'tunnel', r.auditNote);
    res.json(r);
  }),
);
router.post(
  '/status-pages/:id/notes',
  requireAdmin,
  wrap(async (req, res) => {
    const r = await status.note(req.params.id, req.body || {}, who(req));
    changed(req, req.params.id, `status note on "${r.title}": ${String(req.body?.title || req.body?.state || '').slice(0, 80)}`);
    res.json(r);
  }),
);

router.get(
  '/:id',
  wrap(async (req, res) => res.json(await uptime.stats(req.params.id, { hours: req.query.hours }))),
);
router.post(
  '/',
  requireAdmin,
  wrap(async (req, res) => {
    const m = await uptime.create(req.body || {}, who(req));
    audit.event('console.uptime.changed', req, { target: m.url, message: `added monitor "${m.name}"` });
    res.json(m);
  }),
);
router.put(
  '/:id',
  requireAdmin,
  wrap(async (req, res) => {
    const m = await uptime.update(req.params.id, req.body || {}, who(req));
    audit.event('console.uptime.changed', req, { target: m.url, message: `changed monitor "${m.name}"${m.enabled ? '' : ' (paused)'}` });
    res.json(m);
  }),
);
router.delete(
  '/:id',
  requireAdmin,
  wrap(async (req, res) => {
    const m = await uptime.remove(req.params.id);
    audit.event('console.uptime.changed', req, { target: m.url, message: `deleted monitor "${m.name}"` });
    res.json({ deleted: true });
  }),
);
router.post(
  '/:id/check',
  (req, res, next) => (req.session.user.role === 'viewer' ? res.status(403).json({ error: 'Your console account is read-only (viewer).', code: 'READ_ONLY' }) : next()),
  wrap(async (req, res) => res.json(await uptime.checkNow(req.params.id))),
);

module.exports = router;
