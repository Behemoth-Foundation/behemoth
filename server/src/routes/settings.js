/**
 * =============================================================================
 * routes/settings.js — Settings app API
 * =============================================================================
 * Everyone (their OWN preferences — services/prefs.js):
 *   GET  /api/settings/prefs                 { theme, background, icons }
 *   PUT  /api/settings/prefs                 { theme?, background?, icons? }
 *   PUT  /api/settings/background            raw PNG / JPEG / WebP (≤ 10 MB) → becomes
 *                                            the background
 *   GET  /api/settings/background/:file      an uploaded picture (signed-in only)
 * Admins only (Users — services/consoleUsers.js; changes need a fresh 2FA
 * code and are audited; the person is signed out of every device when their
 * account is disabled, deleted or reset):
 *   GET    /api/settings/users               Behemoth's accounts (+ open
 *                                            sessions each) and the roles
 *   POST   /api/settings/users               { username, displayName, email, role }
 *                                            → { user, tempPassword }  (shown ONCE)
 *   PATCH  /api/settings/users/:id           { displayName?, email?, role?, active? }
 *   POST   /api/settings/users/:id/reset-password  → { tempPassword }
 *   POST   /api/settings/users/:id/reset-2fa
 *   POST   /api/settings/users/:id/sign-out  end every session of that account
 *   GET    /api/settings/users/:id/sign-ins  recent sign-ins + failed attempts
 *   DELETE /api/settings/users/:id
 * The LAST active admin can't be demoted, disabled or deleted (409
 * LAST_ADMIN) — services/consoleUsers.js.
 * =============================================================================
 */

const express = require('express');
const config = require('../config/env');
const prefs = require('../services/prefs');
const consoleUsers = require('../services/consoleUsers');
const audit = require('../utils/audit');
const { requireAdmin, requireStepUp, forget } = require('../middleware/auth');

const router = express.Router();
const me = (req) => req.session.user;

const wrap = (fn) => async (req, res, next) => {
  try {
    res.json(await fn(req, res));
  } catch (err) {
    if (err.status) return res.status(err.status).json({ error: err.message, code: err.code });
    return next(err);
  }
};

// ---- Preferences ----------------------------------------------------------------
router.get('/prefs', wrap((req) => prefs.get(me(req))));
router.put('/prefs', wrap((req) => prefs.set(me(req), { theme: req.body?.theme, background: req.body?.background, icons: req.body?.icons })));
router.put('/background', wrap((req) => prefs.upload(me(req), req)));
router.get('/background/:file', (req, res) => {
  const p = prefs.imagePath(req.params.file);
  if (!p) return res.status(404).json({ error: 'Not found' });
  res.set('Cache-Control', 'private, max-age=86400');
  res.set('X-Content-Type-Options', 'nosniff');
  return res.sendFile(p);
});

// ---- Users (admins) --------------------------------------------------------------------
router.get(
  '/users',
  requireAdmin,
  wrap(async () => ({
    users: await consoleUsers.list(),
    roles: consoleUsers.ROLES,
  })),
);

/** Run an admin change + audit it (refusals too) + drop the cached "still allowed". */
const change = (event, fn) =>
  wrap(async (req) => {
    try {
      const out = await fn(req);
      const target = out?.user?.username || out?.username || req.params.id;
      audit.event(event, req, { target, message: out?.message });
      if (req.params.id) forget('console', req.params.id);
      return out;
    } catch (err) {
      audit.event(event, req, { target: req.params.id || req.body?.username, message: `REFUSED: ${err.message}`.slice(0, 300), severity: 'medium' });
      throw err;
    }
  });

router.post('/users', requireAdmin, requireStepUp, change('console.user.created', (req) => consoleUsers.create(req.body || {}, me(req).username)));
router.patch(
  '/users/:id',
  requireAdmin,
  requireStepUp,
  change('console.user.updated', async (req) => {
    const user = await consoleUsers.update(req.params.id, req.body || {}, me(req));
    // Disabled → signed out everywhere right away.
    if (req.body?.active === false) await consoleUsers.revokeSessions(req.params.id);
    return { user, message: Object.keys(req.body || {}).join(', ') };
  }),
);
router.post(
  '/users/:id/reset-password',
  requireAdmin,
  requireStepUp,
  change('console.user.password_reset', async (req) => {
    const r = await consoleUsers.resetPassword(req.params.id);
    await consoleUsers.revokeSessions(req.params.id);
    return r;
  }),
);
router.post(
  '/users/:id/reset-2fa',
  requireAdmin,
  requireStepUp,
  change('console.user.2fa_reset', async (req) => {
    const user = await consoleUsers.resetTwoFactor(req.params.id);
    await consoleUsers.revokeSessions(req.params.id);
    return { user };
  }),
);
router.post(
  '/users/:id/sign-out',
  requireAdmin,
  requireStepUp,
  change('console.user.signed_out', async (req) => {
    const user = await consoleUsers.byId(req.params.id);
    if (!user) throw Object.assign(new Error('No such account.'), { status: 404 });
    const ended = await consoleUsers.revokeSessions(req.params.id);
    return { user: consoleUsers.publicUser(user), ended, message: `${ended} session(s) ended` };
  }),
);
// Reading someone's sign-in history: admins only, no step-up (it changes nothing).
router.get(
  '/users/:id/sign-ins',
  requireAdmin,
  wrap((req) => consoleUsers.signIns(req.params.id)),
);
router.delete(
  '/users/:id',
  requireAdmin,
  requireStepUp,
  change('console.user.deleted', async (req) => {
    const user = await consoleUsers.remove(req.params.id, me(req));
    await consoleUsers.revokeSessions(req.params.id);
    return { user };
  }),
);

module.exports = router;
