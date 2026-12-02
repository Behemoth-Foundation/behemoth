/**
 * =============================================================================
 * middleware/originCheck.js — CSRF guard for anything that changes state
 * =============================================================================
 * Browsers always send an Origin header on POST / PUT / PATCH / DELETE. If it
 * isn't one of BEHEMOTH_ORIGIN, the request came from another website and is
 * refused (on top of the sameSite=strict cookie). GET / HEAD never change
 * anything, so they pass.
 * =============================================================================
 */

const config = require('../config/env');
const audit = require('../utils/audit');

const SAFE = new Set(['GET', 'HEAD', 'OPTIONS']);

function originCheck(req, res, next) {
  if (SAFE.has(req.method)) return next();
  const origin = req.get('origin');
  if (origin && config.origins.includes(origin)) return next();
  audit.event('console.csrf.blocked', req, { message: `origin "${String(origin || '(none)').slice(0, 100)}"` });
  return res.status(403).json({ error: 'Request refused (wrong origin).' });
}

module.exports = originCheck;
