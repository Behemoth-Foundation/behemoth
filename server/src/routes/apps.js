/**
 * =============================================================================
 * routes/apps.js — The App Store (services/apps.js)
 * =============================================================================
 *   GET /api/apps                 every app: on / off, core, available here   everyone
 *   PUT /api/apps/:id { enabled }  switch one on / off               ADMIN + step-up
 * Switching an app off hides it for EVERY account and closes its API, so it
 * needs an admin with a fresh 2FA code, and it is audited.
 * =============================================================================
 */

const express = require('express');
const apps = require('../services/apps');
const audit = require('../utils/audit');
const { requireAdmin, requireStepUp } = require('../middleware/auth');

const router = express.Router();

router.get('/', async (_req, res) => res.json({ apps: apps.catalog({ hostAgent: Boolean(await require('../agents/host').active().catch(() => null)) }), categories: apps.CATEGORIES }));

router.put('/:id', requireAdmin, requireStepUp, async (req, res, next) => {
  try {
    const r = await apps.set(req.params.id, req.body?.enabled !== false, req.session.user.username);
    audit.event('console.apps.changed', req, { target: r.name, message: `${r.name} switched ${r.enabled ? 'ON' : 'OFF'} (App Store)` });
    res.json({ ...r, apps: apps.catalog({ hostAgent: Boolean(await require('../agents/host').active().catch(() => null)) }) });
  } catch (err) {
    if (err.status) return res.status(err.status).json({ error: err.message, code: err.code });
    return next(err);
  }
});

module.exports = router;
