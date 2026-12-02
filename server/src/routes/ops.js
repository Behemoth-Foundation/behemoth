/**
 * =============================================================================
 * routes/ops.js — Deploy center + Jobs apps (services/ops.js) — ADMINS ONLY
 * =============================================================================
 *   GET  /api/ops                 helper state, the checkout vs GitHub, Ubuntu
 *                                 updates + reboot needed, Node.js version
 *   GET  /api/ops/npm?refresh=1   outdated npm packages per project (cached 6 h)
 *   GET  /api/ops/runs            what was done (deploys, roll-backs, updates…)
 *   GET  /api/ops/runs/:id        one, with its live log while it runs
 *   POST /api/ops/deploy          { code, ref? }  deploy Behemoth itself (ref = roll back)
 *   POST /api/ops/apt             { code, mode }        Ubuntu updates: security | all
 *   POST /api/ops/reboot          { code, minutes }     reboot in N minutes
 *   POST /api/ops/reboot/cancel   { code }
 *   GET  /api/ops/jobs            crontabs + systemd timers (helper) + Behemoth's own jobs
 *   POST /api/ops/jobs/run        { code, id, label }   run one now
 *
 * Site deploys (sites/deploys.js — the configs are saved via /api/sites):
 *   GET  /api/ops/site-deploys                       every site's configs + approval status
 *   POST /api/ops/site-deploys/:site/:deploy/approve { code }   into the root allow-list
 *   POST /api/ops/site-deploys/:site/:deploy/run     { code }   run the APPROVED copy
 *   POST /api/ops/site-deploys/:site/:deploy/remove  { code, forget }  off the allow-list
 *                                                    (forget = delete the config too)
 * Self-update (services/updates.js):
 *   GET  /api/ops/updates?refresh=1   running version, newer signed releases
 *   POST /api/ops/updates/apply       { code, version }  download → root helper
 *                                     checks the signature → deploys it
 *
 * Every action needs the "Behemoth server actions" code — checked by the ROOT
 * helper itself against a secret Behemoth can't read. That code is the
 * confirmation here (no console step-up on top). All audited.
 * =============================================================================
 */

const express = require('express');
const { requireAdmin } = require('../middleware/auth');
const audit = require('../utils/audit');
const security = require('../services/security');
const ops = require('../services/ops');
const deploys = require('../sites/deploys');
const updates = require('../services/updates');

const router = express.Router();
const who = (req) => req.session.user.username;
const wrap = (fn) => (req, res, next) => Promise.resolve(fn(req, res)).catch((err) => (err.status ? res.status(err.status).json({ error: err.message, code: err.code }) : next(err)));

router.use(requireAdmin);

/** Audit every attempt — failed codes too (the helper logs them as well). */
const act = (label, fn) =>
  wrap(async (req, res) => {
    try {
      const r = await fn(req);
      audit.event('console.ops.action', req, { target: r.ref || r.job || r.kind, message: `${label}${r.unit ? ` (${r.unit})` : ''}` });
      res.json(r);
    } catch (err) {
      audit.event('console.ops.refused', req, { message: `${label} refused: ${err.message}` });
      throw err;
    }
  });

router.get(
  '/',
  wrap(async (_req, res) => {
    const [helper, git, updates] = await Promise.all([ops.helperStatus(), ops.gitStatus(), security.updates()]);
    res.json({ helper, git, updates, node: process.version });
  }),
);
router.get(
  '/npm',
  wrap(async (req, res) => res.json(await ops.npmOutdated({ refresh: req.query.refresh === '1' }))),
);
router.get(
  '/runs',
  wrap(async (_req, res) => res.json({ runs: await ops.listRuns() })),
);
router.get(
  '/runs/:id',
  wrap(async (req, res) => res.json(await ops.getRun(req.params.id))),
);
router.post(
  '/deploy',
  act('deploy', (req) => ops.deploy({ code: req.body?.code, ref: req.body?.ref, by: who(req) })),
);
router.post(
  '/apt',
  act('Ubuntu updates', (req) => ops.apt({ code: req.body?.code, mode: req.body?.mode === 'all' ? 'all' : 'security', by: who(req) })),
);
router.post(
  '/reboot',
  act('reboot scheduled', (req) => ops.reboot({ code: req.body?.code, minutes: req.body?.minutes, by: who(req) })),
);
router.post(
  '/reboot/cancel',
  act('reboot cancelled', (req) => ops.rebootCancel({ code: req.body?.code, by: who(req) })),
);
router.get(
  '/jobs',
  wrap(async (_req, res) => {
    let server = { cron: [], timers: [] };
    let serverError = null;
    try {
      server = await ops.helper('GET', '/cron');
    } catch (err) {
      serverError = err.message;
    }
    res.json({ ...server, serverError, consoleJobs: await ops.consoleJobs() });
  }),
);
router.post(
  '/jobs/run',
  act('run job now', (req) => ops.runJob({ code: req.body?.code, id: String(req.body?.id || ''), label: String(req.body?.label || '').slice(0, 200), by: who(req) })),
);

// ---- Site deploys ----------------------------------------------------------------
router.get(
  '/site-deploys',
  wrap(async (_req, res) => res.json(await deploys.overview())),
);
router.post(
  '/site-deploys/:site/:deploy/approve',
  act('deploy config approved', async (req) => {
    const r = await deploys.approve(req.params.site, req.params.deploy, req.body?.code, who(req));
    return { job: `${r.site} — ${r.name}`, ok: true };
  }),
);
router.post(
  '/site-deploys/:site/:deploy/run',
  act('site deploy', (req) => deploys.run(req.params.site, req.params.deploy, req.body?.code, who(req))),
);
router.post(
  '/site-deploys/:site/:deploy/remove',
  act('deploy config removed', async (req) => {
    const r = await deploys.remove(req.params.site, req.params.deploy, req.body?.code, who(req), { forgetToo: req.body?.forget === true });
    return { job: `${r.site} — ${r.name}`, ok: true };
  }),
);

// ---- Self-update -------------------------------------------------------------------
router.get(
  '/updates',
  wrap(async (req, res) => res.json(await updates.check({ refresh: req.query.refresh === '1' }))),
);
router.post(
  '/updates/apply',
  act('Behemoth update', (req) => updates.apply({ code: req.body?.code, version: String(req.body?.version || ''), by: who(req) })),
);

module.exports = router;
