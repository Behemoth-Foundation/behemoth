/**
 * =============================================================================
 * routes/backups.js — The Backups app (backups/) — ADMINS ONLY
 * =============================================================================
 *   GET    /api/backups                       destinations, jobs, recent runs, tools, mode
 *   POST   /api/backups/destinations          { name, type, config, recoveryKey? }
 *                                             → { destination, recoveryKey } (shown ONCE)   + step-up
 *   PUT    /api/backups/destinations/:id      (empty secrets = keep)                       + step-up
 *   DELETE /api/backups/destinations/:id      (the backups there are NOT deleted)          + step-up
 *   POST   /api/backups/jobs   ·   PUT/DELETE /api/backups/jobs/:id                         + step-up
 *   POST   /api/backups/jobs/:id/run          { op: backup | test | unlock }
 *   GET    /api/backups/jobs/:id/snapshots
 *   POST   /api/backups/jobs/:id/restore      { snapshot, files: none|new|inplace,
 *                                               databases: [{ name, mode: new|replace }], code? }  + step-up
 *   POST   /api/backups/jobs/:id/approve      { code }   (a real server: the ROOT allow-list)
 *   POST   /api/backups/tools/install         { code }   (a real server: restic + rclone + mongodump)
 *   GET    /api/backups/runs/:id              one run with its log
 *   GET    /api/backups/agents/:id/tools      the tools on an agent's server (Phase 18b)
 *   POST   /api/backups/agents/:id/tools      { code }   install them there (the AGENT's code)
 * A job on an agent's server (job.agentId): approve / restore / remove take
 * THAT AGENT's code (backups/index.js).
 * Backups hold everything — only admins, risky changes need a fresh 2FA
 * code, and every change / restore is audited (never a secret).
 * =============================================================================
 */

const express = require('express');
const backups = require('../backups');
const audit = require('../utils/audit');
const { requireAdmin, requireStepUp } = require('../middleware/auth');

const router = express.Router();
const who = (req) => req.session.user.username;

const wrap = (event, fn) => async (req, res, next) => {
  try {
    const out = await fn(req);
    if (event) audit.event(event, req, { target: out?.name || out?.destination?.name || out?.job?.name || req.params.id, message: out?.auditNote });
    res.json(out);
  } catch (err) {
    if (event && err.status) audit.event(event, req, { target: req.params.id, message: `REFUSED: ${err.message}`.slice(0, 300), severity: 'medium' });
    if (err.status) return res.status(err.status).json({ error: err.message, code: err.code });
    return next(err);
  }
};

router.use(requireAdmin);
router.get('/', wrap(null, () => backups.overview()));
router.post('/destinations', requireStepUp, wrap('console.backup.changed', (req) => backups.createDest(req.body || {}, who(req))));
router.put('/destinations/:id', requireStepUp, wrap('console.backup.changed', (req) => backups.updateDest(req.params.id, req.body || {}, who(req))));
router.delete('/destinations/:id', requireStepUp, wrap('console.backup.changed', (req) => backups.removeDest(req.params.id)));
router.post('/jobs', requireStepUp, wrap('console.backup.changed', (req) => backups.createJob(req.body || {}, who(req))));
router.put('/jobs/:id', requireStepUp, wrap('console.backup.changed', (req) => backups.updateJob(req.params.id, req.body || {}, who(req))));
// DELETE carries { code } for a job approved on an agent (its copy comes off the agent too).
router.delete('/jobs/:id', requireStepUp, wrap('console.backup.changed', (req) => backups.removeJob(req.params.id, req.body?.code || req.query.code, who(req))));
router.post(
  '/jobs/:id/run',
  wrap('console.backup.run', async (req) => {
    const op = ['backup', 'test', 'unlock'].includes(req.body?.op) ? req.body.op : 'backup';
    const run = await backups.startRun(req.params.id, op, { by: who(req) });
    return { run, name: run.job, auditNote: `started ${op}` };
  }),
);
router.get('/jobs/:id/snapshots', wrap(null, (req) => backups.snapshots(req.params.id)));
router.post('/jobs/:id/restore', requireStepUp, wrap('console.backup.restore', (req) => backups.restore(req.params.id, req.body || {}, who(req))));
router.post('/jobs/:id/approve', wrap('console.backup.changed', (req) => backups.approve(req.params.id, req.body?.code, who(req))));
router.post('/tools/install', wrap('console.backup.changed', (req) => backups.installTools(req.body?.code, who(req))));
router.get('/runs/:id', wrap(null, (req) => backups.getRun(req.params.id)));
router.get('/agents/:id/tools', wrap(null, async (req) => ({ tools: await backups.agentTools(req.params.id) })));
router.post('/agents/:id/tools', wrap('console.backup.changed', (req) => backups.installTools(req.body?.code, who(req), req.params.id)));

module.exports = router;
