/**
 * =============================================================================
 * routes/updates.js — The Updates app (updates/) — ADMINS ONLY
 * =============================================================================
 *   GET  /api/updates                  what needs updating (Ubuntu, Node.js, each
 *                                      site's npm, Behemoth, Security findings)
 *   GET  /api/updates/images?refresh=1 ask the registries again (Docker images)
 *   GET  /api/updates/npm?refresh=1    run npm audit for every local site again
 *   POST /api/updates/run              { apt?: security|all, node?, npm?: [siteId],
 *                                        reboot?: { minutes, always }, announce?:
 *                                        { sites, minutes, notice }, code }
 *   GET  /api/updates/runs/:id         one run: its steps, log and result
 *   POST /api/updates/self             { code, version }  Behemoth's signed release
 *   GET  /api/updates/apps?refresh=1   custom apps that publish updates (bhm/updates.js)
 *   POST /api/updates/apps/:id/fetch   download a newer version + the install preview
 *                                      (installing it is the normal POST /api/bhm/install)
 * On a real server every update needs the SERVER CODE — the root ops helper
 * checks it (it's the confirmation; no 2FA step-up on top). In development /
 * Docker only npm fixes of Behemoth-owned folders run (2FA step-up) — unless a
 * HOST AGENT is set up (agents/host.js): then Ubuntu updates + reboot run on
 * the host, confirmed by that agent's code. Audited.
 * =============================================================================
 */

const express = require('express');
const updates = require('../updates');
const audit = require('../utils/audit');
const { requireAdmin, requireStepUp } = require('../middleware/auth');
const ops = require('../services/ops');

const router = express.Router();
const who = (req) => req.session.user.username;

const wrap = (event, fn) => async (req, res, next) => {
  try {
    const out = await fn(req);
    if (event) audit.event(event, req, { target: 'updates', message: out?.auditNote });
    res.json(out);
  } catch (err) {
    if (event && err.status) audit.event(event, req, { target: 'updates', message: `REFUSED: ${err.message}`.slice(0, 300), severity: 'medium' });
    if (err.status) return res.status(err.status).json({ error: err.message, code: err.code });
    return next(err);
  }
};
/** On a real server the root helper's code is the confirmation; elsewhere a 2FA step-up. */
// In Docker with a host agent, Ubuntu / reboot runs on the HOST — the AGENT's code is the confirmation there.
const confirm = async (req, res, next) => {
  if (ops.helperUp()) return next();
  const hostPlan = req.body?.apt || req.body?.reboot;
  if (hostPlan && (await require('../agents/host').active().catch(() => null))) return next();
  return requireStepUp(req, res, next);
};

router.use(requireAdmin);
router.get('/', wrap(null, () => updates.overview()));
router.get('/images', wrap(null, (req) => updates.dockerImages({ refresh: req.query.refresh === '1' })));
router.get('/npm', wrap(null, (req) => updates.npmAudit({ refresh: req.query.refresh === '1' })));
router.post('/run', confirm, wrap('console.update.run', (req) => updates.runUpdate(req.body || {}, who(req))));
router.get('/runs/:id', wrap(null, (req) => updates.getRun(req.params.id)));
router.get('/apps', wrap(null, (req) => require('../bhm/updates').check({ refresh: req.query.refresh === '1' })));
router.post('/apps/:id/fetch', wrap(null, async (req) => ({ ...(await require('../bhm/updates').fetchUpdate(req.params.id, who(req))), needsServerCode: ops.helperUp() })));
router.post('/self', wrap('console.update.run', (req) => updates.applySelf(req.body || {}, who(req))));

module.exports = router;
