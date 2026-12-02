/**
 * =============================================================================
 * routes/notify.js — Settings → Notifications (notify/)
 * =============================================================================
 *   GET    /api/notify                     channels, rules, settings, recent sends
 *   POST   /api/notify/channels            { name, type, config, personal? }
 *   PUT    /api/notify/channels/:id        same (empty secrets = keep)
 *   DELETE /api/notify/channels/:id
 *   POST   /api/notify/channels/:id/test   send a test now
 *   POST   /api/notify/rules               { name, events, minSeverity, channels, delivery, personal? }
 *   PUT    /api/notify/rules/:id   ·   DELETE /api/notify/rules/:id
 *   PUT    /api/notify/settings            { smtp?, quiet?, dedupeMinutes?, digestHour?, digestWeekday? }  ADMIN
 * WHO: SHARED channels and rules are for admins (with a fresh 2FA code —
 * they hold webhooks and passwords). Everyone may keep PERSONAL ones (their
 * own email, ntfy, Pushover, Telegram) — no code needed, only their own.
 * Every change is audited (console.notify.changed) — never a secret.
 * =============================================================================
 */

const express = require('express');
const notify = require('../notify');
const audit = require('../utils/audit');
const { requireAdmin, requireStepUp } = require('../middleware/auth');

const router = express.Router();
const me = (req) => req.session.user;

const wrap = (fn) => async (req, res, next) => {
  try {
    res.json(await fn(req));
  } catch (err) {
    if (err.status) return res.status(err.status).json({ error: err.message, code: err.code });
    return next(err);
  }
};

/** Shared things need an admin + step-up; personal ones only the signed-in person. */
const sharedNeedsAdmin = (req, res, next) => {
  const shared = req.session.user.role === 'admin' && !req.body?.personal && !req.isPersonalTarget;
  if (!shared) return next();
  return requireStepUp(req, res, next);
};

/** For PUT / DELETE / test: is the target someone's personal one? (then no step-up) */
const lookPersonal = (collection) => async (req, _res, next) => {
  try {
    const { ObjectId } = require('mongodb');
    if (ObjectId.isValid(req.params.id)) {
      const doc = await require('../config/db').getClient().db().collection(collection).findOne({ _id: new ObjectId(req.params.id) }, { projection: { owner: 1 } });
      req.isPersonalTarget = Boolean(doc?.owner);
    }
    next();
  } catch (err) {
    next(err);
  }
};

const changed = (req, what) => audit.event('console.notify.changed', req, { target: what.name || what.id, message: what.note });

router.get('/', wrap((req) => notify.overview(me(req))));

router.post('/channels', sharedNeedsAdmin, wrap(async (req) => {
  const c = await notify.createChannel(req.body || {}, me(req));
  changed(req, { name: c.name, note: `added ${c.owner ? 'personal ' : ''}${c.typeLabel} channel "${c.name}"` });
  return c;
}));
router.put('/channels/:id', lookPersonal('notifyChannels'), sharedNeedsAdmin, wrap(async (req) => {
  const c = await notify.updateChannel(req.params.id, req.body || {}, me(req));
  changed(req, { name: c.name, note: `changed channel "${c.name}"` });
  return c;
}));
router.delete('/channels/:id', lookPersonal('notifyChannels'), sharedNeedsAdmin, wrap(async (req) => {
  const c = await notify.removeChannel(req.params.id, me(req));
  changed(req, { name: c.name, note: `removed channel "${c.name}"` });
  return c;
}));
router.post('/channels/:id/test', wrap(async (req) => {
  const r = await notify.testChannel(req.params.id, me(req));
  changed(req, { name: r.name, note: `test to "${r.name}": ${r.ok ? 'OK' : `FAILED — ${r.error}`}` });
  return r;
}));

router.post('/rules', sharedNeedsAdmin, wrap(async (req) => {
  const r = await notify.createRule(req.body || {}, me(req));
  changed(req, { name: r.name, note: `added ${r.owner ? 'personal ' : ''}rule "${r.name}"` });
  return r;
}));
router.put('/rules/:id', lookPersonal('notifyRules'), sharedNeedsAdmin, wrap(async (req) => {
  const r = await notify.updateRule(req.params.id, req.body || {}, me(req));
  changed(req, { name: r.name, note: `changed rule "${r.name}"` });
  return r;
}));
router.delete('/rules/:id', lookPersonal('notifyRules'), sharedNeedsAdmin, wrap(async (req) => {
  const r = await notify.removeRule(req.params.id, me(req));
  changed(req, { name: r.name, note: `removed rule "${r.name}"` });
  return r;
}));

router.put('/settings', requireAdmin, requireStepUp, wrap(async (req) => {
  const s = await notify.setSettings(req.body || {}, me(req).username);
  changed(req, { name: 'settings', note: 'changed notification settings' });
  return s;
}));

module.exports = router;
