/**
 * =============================================================================
 * routes/sites.js — The Sites app API (sites/index.js)
 * =============================================================================
 *   GET    /api/sites                 every site (+ capabilities)        everyone
 *   GET    /api/sites/:id             one site                           everyone
 *   POST   /api/sites/check           the wizard's live checks on a DRAFT  ADMIN
 *   POST   /api/sites                 add a site                 ADMIN + step-up
 *   PUT    /api/sites/:id             change a site              ADMIN + step-up
 *   POST   /api/sites/:id/check       check a stored site again           ADMIN
 *   DELETE /api/sites/:id             remove it (Behemoth forgets it — nothing
 *                                     on disk is touched)        ADMIN + step-up
 *   PUT    /api/sites/:id/firewall { mode, cloudflare? }  SOC blocks → ADMIN + step-up
 *   POST   /api/sites/:id/feed-token          block-list feed token  ADMIN + step-up
 *   POST   /api/sites/:id/agent/approve { code }   approve on its agent  ADMIN
 *   POST   /api/sites/:id/agent/remove  { code }   off its agent's list   ADMIN
 *   POST   /api/sites/:id/deploys          add a deploy config   ADMIN + step-up
 *   PUT    /api/sites/:id/deploys/:did     change it (needs re-approval
 *                                          before it runs again) ADMIN + step-up
 *   DELETE /api/sites/:id/deploys/:did     delete one that ISN'T on the
 *                                          server's allow-list   ADMIN + step-up
 *   (Approve / run / take off the allow-list: /api/ops/site-deploys — a
 *   server code each.)
 *   PUT    /api/sites/:id/maintenance { url, newSecret? }  the maintenance
 *                                          webhook (the secret is returned
 *                                          ONCE, when made)  ADMIN + step-up
 *   POST   /api/sites/:id/maintenance/test  send a signed test; a 2xx = the
 *                                          site is connected           ADMIN
 *   DELETE /api/sites/:id/maintenance      forget it          ADMIN + step-up
 * Changes are audited (console.site.*). A site's database URI is never
 * returned — only "set" and its host.
 * =============================================================================
 */

const express = require('express');
const sites = require('../sites');
const deploys = require('../sites/deploys');
const webhooks = require('../maintenance/webhooks');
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

/** Run a change + audit it (refusals too, without the details). */
const change = (event, fn) =>
  wrap(async (req) => {
    try {
      const out = await fn(req);
      // auditNote: what changed (deploy configs); a site's own change logs its domain.
      audit.event(event, req, { target: out?.name || req.params.id, message: out?.auditNote || out?.domain || undefined });
      return out;
    } catch (err) {
      audit.event(event, req, { target: req.params.id || req.body?.name, message: `REFUSED: ${err.message}`.slice(0, 300), severity: 'medium' });
      throw err;
    }
  });

router.get('/', wrap(async () => ({ sites: await sites.list(), formats: sites.LOG_FORMATS, processKinds: sites.PROCESS_KINDS })));
router.post('/check', requireAdmin, wrap((req) => sites.check(req.body || {}, who(req))));
// "Serve it" (sites/hosting.js, Phase 16): the site's web server from its fields.
const hosting = require('../sites/hosting');
router.get('/hosting/runs/:runId', requireAdmin, wrap((req) => hosting.run(req.params.runId)));
router.get('/:id', wrap((req) => sites.get(req.params.id)));
router.get('/:id/hosting/preview', requireAdmin, wrap((req) => hosting.preview(req.params.id)));
// The server code (helper / agent) is checked by root / the agent; step-up on top (Docker has no server code).
router.post('/:id/hosting/apply', requireAdmin, requireStepUp, change('console.site.hosting', (req) => hosting.apply(req.params.id, { code: req.body?.code, cert: req.body?.cert }, who(req))));
router.post('/:id/hosting/remove', requireAdmin, requireStepUp, change('console.site.hosting', (req) => hosting.remove(req.params.id, { code: req.body?.code }, who(req))));
router.post('/', requireAdmin, requireStepUp, change('console.site.created', (req) => sites.create(req.body || {}, who(req), who(req))));
router.put('/:id', requireAdmin, requireStepUp, change('console.site.updated', (req) => sites.update(req.params.id, req.body || {}, who(req), who(req))));
router.post('/:id/check', requireAdmin, wrap((req) => sites.recheck(req.params.id, who(req))));
router.delete('/:id', requireAdmin, requireStepUp, change('console.site.deleted', (req) => sites.remove(req.params.id)));
// How SOC blocks reach this site: none | behemoth | feed | cloudflare (soc/firewalls.js).
router.put('/:id/firewall', requireAdmin, requireStepUp, change('console.soc.firewall', (req) => sites.setFirewall(req.params.id, req.body || {}, who(req))));
// The SOC block-list feed token for this site's app (shown once; replaces the old one).
router.post('/:id/feed-token', requireAdmin, requireStepUp, change('console.site.updated', (req) => require('../agents/feed').createToken(req.params.id, who(req))));
// A site on another server: approve it on its agent / take it off (the AGENT's code).
router.post('/:id/agent/approve', requireAdmin, change('console.agent.action', (req) => sites.approveOnAgent(req.params.id, req.body?.code, who(req))));
router.post('/:id/agent/remove', requireAdmin, change('console.agent.action', (req) => sites.removeFromAgent(req.params.id, req.body?.code, who(req))));
router.post('/:id/deploys', requireAdmin, requireStepUp, change('console.site.updated', async (req) => ({ ...(await deploys.add(req.params.id, req.body || {}, who(req))), auditNote: 'deploy config added' })));
router.put('/:id/deploys/:did', requireAdmin, requireStepUp, change('console.site.updated', async (req) => ({ ...(await deploys.update(req.params.id, req.params.did, req.body || {}, who(req))), auditNote: 'deploy config changed' })));
router.delete(
  '/:id/deploys/:did',
  requireAdmin,
  requireStepUp,
  change('console.site.updated', async (req) => {
    // One that's on the server's allow-list needs a server code to take off
    // (POST /api/ops/site-deploys/…/remove { forget: true }).
    const o = await deploys.overview();
    const d = o.sites.find((x) => x.id === req.params.id)?.deploys.find((x) => x.id === req.params.did);
    if (d && d.status !== 'not_approved') throw Object.assign(new Error('This config is approved on the server — remove it with a server code (it comes off the allow-list too).'), { status: 409, code: 'APPROVED' });
    return { ...(await deploys.forget(req.params.id, req.params.did)), auditNote: 'deploy config deleted' };
  }),
);
// Maintenance notices: the site's webhook (maintenance/webhooks.js).
router.put('/:id/maintenance', requireAdmin, requireStepUp, change('console.site.updated', (req) => webhooks.setHook(req.params.id, req.body || {}, who(req))));
router.post('/:id/maintenance/test', requireAdmin, change('console.site.updated', (req) => webhooks.testHook(req.params.id, who(req))));
router.delete('/:id/maintenance', requireAdmin, requireStepUp, change('console.site.updated', (req) => webhooks.removeHook(req.params.id)));

module.exports = router;
