/**
 * =============================================================================
 * routes/agents.js — Managing Behemoth agents (signed-in users)
 * =============================================================================
 *   GET    /api/agents                    every agent + online / stats / allow-list
 *   POST   /api/agents/token  { name }    a one-time install command   ADMIN + step-up
 *   PUT    /api/agents/:id    { name }    rename                       ADMIN + step-up
 *   DELETE /api/agents/:id                remove (revoke)               ADMIN + step-up
 *   GET    /api/agents/:id/status         ask it: version, allow-list, log sources
 *   GET    /api/agents/:id/firewall       its blocks
 *   POST   /api/agents/:id/firewall/block   { ip, minutes, reason }   ADMIN
 *   POST   /api/agents/:id/firewall/unblock { ip }                    ADMIN
 *   GET    /api/agents/host               which agent is Behemoth's host (Docker installs)
 *   PUT    /api/agents/:id/host  { code } make it Behemoth's host        ADMIN + the AGENT's code
 *   POST   /api/agents/host/clear { code } stop using it as the host     ADMIN + the AGENT's code
 * (Approving a site / deploy config on an agent: routes/sites.js +
 * routes/ops.js — they need the AGENT's code.)
 * Everything that changes something is audited (console.agent.*).
 * =============================================================================
 */

const express = require('express');
const agents = require('../agents');
const agentConsole = require('../agents/console');
const hostAgent = require('../agents/host');
const config = require('../config/env');
const rollout = require('../agents/rollout');
const audit = require('../utils/audit');
const { requireAdmin, requireStepUp } = require('../middleware/auth');

const router = express.Router();
const who = (req) => req.session.user.username;

const wrap = (fn) => async (req, res, next) => {
  try {
    res.json(await fn(req, res));
  } catch (err) {
    if (err.status) return res.status(err.status).json({ error: err.message, code: err.code });
    return next(err);
  }
};
const audited = (event, fn) =>
  wrap(async (req) => {
    try {
      const out = await fn(req);
      audit.event(event, req, { target: out?.name || req.params.id, message: out?.auditNote });
      return out;
    } catch (err) {
      audit.event(event, req, { target: req.params.id, message: `REFUSED: ${err.message}`.slice(0, 300), severity: 'medium' });
      throw err;
    }
  });

router.get('/', wrap(async () => ({ agents: await agents.list() })));

// ---- Behemoth's host (Phase 18b — agents/host.js) ----------------------------
// Only meaningful when Behemoth runs in Docker; the agent's own code approves it.
router.get('/host', wrap(async () => ({ container: config.container, host: await hostAgent.get() })));
router.post(
  '/host/clear',
  requireAdmin,
  audited('console.agent.changed', (req) => hostAgent.clear(req.body?.code, who(req))),
);
router.put(
  '/:id/host',
  requireAdmin,
  audited('console.agent.changed', (req) => hostAgent.set(req.params.id, req.body?.code, who(req))),
);

// ---- agent self-updates (agents/rollout.js) -------------------------------
// The signed release this Behemoth carries + the latest rolling update.
router.get('/release', wrap(async () => ({ offered: rollout.offered(), roll: rollout.latest() })));
// Update these agents, one at a time (step-up: it replaces root code).
router.post(
  '/update',
  requireAdmin,
  requireStepUp,
  audited('console.agent.action', async (req) => {
    const roll = await rollout.start(req.body?.ids, who(req));
    return { roll, name: `${roll.steps.length} agent(s)`, auditNote: `rolling update to ${roll.version}` };
  }),
);
router.get(
  '/update/:roll',
  wrap(async (req) => {
    const roll = rollout.get(req.params.roll);
    if (!roll) throw Object.assign(new Error('No such update.'), { status: 404 });
    return { roll };
  }),
);
router.post(
  '/token',
  requireAdmin,
  requireStepUp,
  audited('console.agent.token', async (req) => ({ ...(await agents.createToken(who(req), { name: req.body?.name })), auditNote: 'install command made' })),
);
router.put('/:id', requireAdmin, requireStepUp, audited('console.agent.changed', (req) => agents.rename(req.params.id, req.body?.name)));
router.delete('/:id', requireAdmin, requireStepUp, audited('console.agent.removed', (req) => agents.remove(req.params.id)));
router.get('/:id/status', wrap((req) => agents.send(req.params.id, 'status', {}, { by: who(req) })));
router.get('/:id/firewall', wrap((req) => agents.send(req.params.id, 'firewall.list', {}, { by: who(req) })));
router.post(
  '/:id/firewall/block',
  requireAdmin,
  audited('console.agent.action', async (req) => ({ ...(await agents.send(req.params.id, 'firewall.block', { ip: req.body?.ip, minutes: req.body?.minutes, reason: req.body?.reason }, { by: who(req) })), auditNote: `block ${req.body?.ip}` })),
);
router.post(
  '/:id/firewall/unblock',
  requireAdmin,
  audited('console.agent.action', async (req) => ({ ...(await agents.send(req.params.id, 'firewall.unblock', { ip: req.body?.ip }, { by: who(req) })), auditNote: `unblock ${req.body?.ip}` })),
);

/**
 * The Agents app's TEST CONSOLE (agents/console.js): read-only actions the
 * agent already supports, plus firewall.test (block + unblock a TEST-NET
 * address). Admins only; every use is audited.
 */
router.post(
  '/:id/console',
  requireAdmin,
  audited('console.agent.action', async (req) => {
    const action = String(req.body?.action || '');
    const r = await agentConsole.run(req.params.id, action, req.body?.params, who(req));
    return { ...r, auditNote: `test console: ${action}` };
  }),
);

module.exports = router;
