/**
 * =============================================================================
 * routes/security.js — Security window API (services/security.js)
 * =============================================================================
 *   GET /api/security          firewall, updates, SSH sign-ins, the app block
 *                              list and how Behemoth is protected
 *   GET /api/security/audit    Behemoth's own audit log, newest first
 *                              (sign-ins, refusals, every change)
 * Read-only: nothing here changes the server.
 * =============================================================================
 */

const express = require('express');
const security = require('../services/security');
const audit = require('../utils/audit');

const router = express.Router();

router.get('/', async (_req, res, next) => {
  try {
    res.json(await security.summary());
  } catch (err) {
    next(err);
  }
});

router.get('/audit', (req, res) => {
  const limit = Math.max(10, Math.min(Number(req.query.limit) || 200, 2000));
  res.json({ events: audit.recent(limit) });
});

module.exports = router;
