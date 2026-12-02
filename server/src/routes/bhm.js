/**
 * =============================================================================
 * routes/bhm.js — Custom apps (.bhm packages, Phase 19) — bhm/index.js
 * =============================================================================
 *   GET    /api/bhm                 the installed custom apps (anyone signed in)
 *   POST   /api/bhm/inspect         the package file as the body
 *                                   (application/octet-stream, ≤ 10 MB) →
 *                                   a preview + a token          ADMIN
 *   POST   /api/bhm/install { token, code? }   install / update it   ADMIN
 *                                   — the SERVER code on a real server (the
 *                                   root ops helper checks it), else a fresh
 *                                   2FA step-up
 *   DELETE /api/bhm/:id             uninstall (its files + storage)   ADMIN + step-up
 *   POST   /api/bhm/:id/call { method, params }   the BRIDGE (bhm/bridge.js):
 *                                   what the app asks for, checked against
 *                                   the permissions granted at install —
 *                                   anyone signed in (the app acts as them,
 *                                   never more than its permissions); audited
 * Installing, updating and removing are audited (console.bhm.changed).
 * The files themselves are served at /bhm-apps/… (app.js → bhm.serve).
 * =============================================================================
 */

const express = require('express');
const bhm = require('../bhm');
const audit = require('../utils/audit');
const ops = require('../services/ops');
const { requireAdmin, requireStepUp } = require('../middleware/auth');

const router = express.Router();
const who = (req) => req.session.user.username;

const wrap = (event, fn) => async (req, res, next) => {
  try {
    const out = await fn(req);
    if (event) audit.event(event, req, { target: out?.app?.id || out?.name || req.params.id, message: out?.auditNote });
    res.json(out);
  } catch (err) {
    if (event && err.status) audit.event(event, req, { target: req.params.id || '', message: `REFUSED: ${err.message}`.slice(0, 300), severity: 'medium' });
    if (err.status) return res.status(err.status).json({ error: err.message, code: err.code });
    return next(err);
  }
};

/** On a real server the server code confirms (checked by the root helper); elsewhere a 2FA step-up. */
async function confirm(req, res, next) {
  if (!ops.helperUp()) return requireStepUp(req, res, next);
  try {
    await ops.helper('POST', '/verify', { json: { code: String(req.body?.code || '') }, user: who(req) });
    return next();
  } catch (err) {
    audit.event('console.bhm.changed', req, { message: `REFUSED: ${err.message}`.slice(0, 300), severity: 'medium' });
    return res.status(err.status || 403).json({ error: err.message, code: err.code || 'BAD_CODE' });
  }
}

router.get('/', wrap(null, async () => ({ apps: await bhm.list() })));
// needsServerCode: the window asks for the server code (a real server) or lets the step-up happen.
router.post('/inspect', requireAdmin, express.raw({ type: () => true, limit: '10mb' }), wrap(null, async (req) => ({ ...(await bhm.inspect(req.body, who(req))), needsServerCode: ops.helperUp() })));
router.post(
  '/install',
  requireAdmin,
  confirm,
  wrap('console.bhm.changed', async (req) => {
    const r = await bhm.install(req.body?.token, who(req));
    bhm.forget();
    return r;
  }),
);
router.post('/:id/call', async (req, res, next) => {
  const method = String(req.body?.method || '').slice(0, 40);
  try {
    const bridge = require('../bhm/bridge');
    await bridge.ensureIndexes();
    const r = await bridge.call(req.params.id, method, req.body?.params, who(req));
    // Reads at low severity, changes (notify, storage writes) at medium.
    audit.event('console.bhm.call', req, { target: req.params.id, message: method, severity: r.read ? 'low' : 'medium' });
    return res.json({ result: r.result });
  } catch (err) {
    audit.event('console.bhm.call', req, { target: req.params.id, message: `REFUSED ${method}: ${err.message}`.slice(0, 300), severity: 'medium' });
    if (err.status) return res.status(err.status).json({ error: err.message, code: err.code });
    return next(err);
  }
});
router.delete(
  '/:id',
  requireAdmin,
  requireStepUp,
  wrap('console.bhm.changed', async (req) => {
    const r = await bhm.remove(req.params.id, who(req));
    bhm.forget();
    return r;
  }),
);

module.exports = router;
