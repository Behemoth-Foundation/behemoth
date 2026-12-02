/**
 * =============================================================================
 * routes/changes.js — The Changes app (maintenance/index.js)
 * =============================================================================
 *   GET    /api/changes?days=14&source=&q=&site=   the change log (app + Behemoth
 *                                            changes, deploys, maintenance windows);
 *                                            site=<id> → only that site's
 *   GET    /api/changes/maintenance          every window (newest first, with how
 *                                            telling its sites went) + the active one
 *                                            + the sites that can be told (connected)
 *                                            + available: show the Maintenance tab?
 *   POST   /api/changes/maintenance          { title, start, end, affects, notice, muteAlerts, sites }  ADMIN
 *   PUT    /api/changes/maintenance/:id      same                                               ADMIN
 *   POST   /api/changes/maintenance/:id/stop cancel (scheduled) / end now (active)              ADMIN
 * A window mutes outage alerts while it runs, so scheduling one is audited.
 * Each window's sites are told by signed webhooks (maintenance/webhooks.js).
 * The Maintenance tab is AVAILABLE when at least one site's webhook is
 * connected — or a window is still planned / running (so it can be ended).
 * =============================================================================
 */

const express = require('express');
const { requireAdmin } = require('../middleware/auth');
const audit = require('../utils/audit');
const maintenance = require('../maintenance');

const router = express.Router();
const who = (req) => req.session.user.username;
const wrap = (fn) => (req, res, next) => Promise.resolve(fn(req, res)).catch((err) => (err.status ? res.status(err.status).json({ error: err.message }) : next(err)));

router.get(
  '/',
  wrap(async (req, res) => res.json(await maintenance.changes(req.query))),
);
router.get(
  '/maintenance',
  wrap(async (_req, res) => {
    const [windows, active, connected] = await Promise.all([maintenance.list(), maintenance.active(), require('../maintenance/webhooks').connectedSites()]);
    const open = windows.some((w) => w.phase === 'scheduled' || w.phase === 'active');
    res.json({ windows, active, connected, available: connected.length > 0 || open, muted: [...maintenance.MUTED_RULES] });
  }),
);
router.post(
  '/maintenance',
  requireAdmin,
  wrap(async (req, res) => {
    const w = await maintenance.create(req.body || {}, who(req));
    audit.event('console.maintenance.changed', req, { target: String(w._id), message: `scheduled maintenance "${w.title}" ${w.start.toISOString()} → ${w.end.toISOString()}${w.muteAlerts ? ' (outage alerts muted)' : ''}` });
    res.json(w);
  }),
);
router.put(
  '/maintenance/:id',
  requireAdmin,
  wrap(async (req, res) => {
    const w = await maintenance.update(req.params.id, req.body || {}, who(req));
    audit.event('console.maintenance.changed', req, { target: String(w._id), message: `changed maintenance "${w.title}" ${w.start.toISOString()} → ${w.end.toISOString()}` });
    res.json(w);
  }),
);
router.post(
  '/maintenance/:id/stop',
  requireAdmin,
  wrap(async (req, res) => {
    const w = await maintenance.stop(req.params.id, who(req));
    audit.event('console.maintenance.changed', req, { target: String(w._id), message: `${w.phase === 'cancelled' ? 'cancelled' : 'ended'} maintenance "${w.title}"` });
    res.json(w);
  }),
);

module.exports = router;
