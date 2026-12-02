/**
 * =============================================================================
 * routes/logs.js — Logs window API (services/logs.js)
 * =============================================================================
 *   GET /api/logs?site=                    the sources (available or why not);
 *                                          site=<id> → only that site's
 *   GET /api/logs/:id/tail?lines=500       the newest lines + a follow cursor
 *   GET /api/logs/:id/older?before=&lines= lines before a byte offset (files)
 *   GET /api/logs/:id/follow?cursor=       new lines since the cursor (live)
 *   GET /api/logs/:id/download             the whole file (files only, audited)
 * Behind requireAuth (app.js). The window polls /follow every 2 s as a
 * background request (doesn't keep an idle console signed in).
 * =============================================================================
 */

const path = require('node:path');
const express = require('express');
const logs = require('../services/logs');
const audit = require('../utils/audit');

const router = express.Router();

const wrap = (fn) => async (req, res, next) => {
  try {
    res.json(await fn(req));
  } catch (err) {
    if (err.status) return res.status(err.status).json({ error: err.message });
    return next(err);
  }
};

router.get('/', wrap((req) => logs.list({ site: req.query.site || '' })));
router.get('/:id/tail', wrap((req) => logs.tail(req.params.id, req.query.lines)));
router.get('/:id/older', wrap((req) => logs.older(req.params.id, req.query.before, req.query.lines)));
router.get('/:id/follow', wrap((req) => logs.follow(req.params.id, req.query.cursor)));

router.get('/:id/download', async (req, res, next) => {
  try {
    const file = await logs.filePath(req.params.id);
    audit.event('console.log.downloaded', req, { target: req.params.id });
    res.download(file, `${req.params.id}-${path.basename(file)}`);
  } catch (err) {
    if (err.status) return res.status(err.status).json({ error: err.message });
    return next(err);
  }
});

module.exports = router;
