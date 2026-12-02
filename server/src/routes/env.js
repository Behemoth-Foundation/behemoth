/**
 * =============================================================================
 * routes/env.js — Env Manager API
 * =============================================================================
 * `target` picks the file: "behemoth" (Behemoth's own .env, the default) or
 * "site:<id>" (a site's .env — only when its .env.example is in Behemoth env
 * syntax, else 409 NOT_SUPPORTED) — ?target= on GETs, in the body on POSTs.
 *
 *   GET  /api/env?target=         sections, fields, values (secrets hidden), version
 *   POST /api/env/reveal  {target, key}   one secret's value     (step-up 2FA)
 *   POST /api/env/apply   {target, changes, version}  → job      (step-up 2FA)
 *   GET  /api/env/jobs/:id        progress of an apply / restore
 *   GET  /api/env/history?target= earlier versions (backups) — who, when, keys
 *   POST /api/env/restore {target, id, version}  → job          (step-up 2FA)
 *
 * All of it is behind requireAuth (app.js). Changing or revealing anything
 * also needs a fresh 2FA code (requireStepUp) unless dev mode is on.
 * =============================================================================
 */

const express = require('express');
const { requireStepUp } = require('../middleware/auth');
const envManager = require('../services/envManager');

const router = express.Router();

/** Turn a thrown { status, message, code } into a JSON answer. */
const wrap = (fn) => async (req, res, next) => {
  try {
    res.json(await fn(req, res));
  } catch (err) {
    if (err.status) return res.status(err.status).json({ error: err.message, code: err.code });
    return next(err);
  }
};

/** A TARGETS id from the query / body (envManager checks it). */
const target = (v) => (v === undefined ? undefined : String(v));

const who = (req) => req.session.user.username;
router.get('/', wrap((req) => envManager.state(target(req.query.target), who(req))));
router.get('/history', wrap(async (req) => ({ items: await envManager.history(target(req.query.target), who(req)) })));
router.get('/jobs/:id', wrap((req) => envManager.jobStatus(req.params.id)));

router.post('/reveal', requireStepUp, wrap(async (req) => ({ key: req.body?.key, value: await envManager.reveal(target(req.body?.target), String(req.body?.key || ''), req) })));
router.post('/apply', requireStepUp, wrap((req) => envManager.apply({ target: target(req.body?.target), changes: req.body?.changes, version: req.body?.version }, req)));
router.post('/restore', requireStepUp, wrap((req) => envManager.restore(target(req.body?.target), req.body?.id, req.body?.version, req)));

module.exports = router;
