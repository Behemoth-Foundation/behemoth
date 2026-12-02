/**
 * =============================================================================
 * routes/vessels.js — /api/vessels (Vessels, the Docker app — Phase 18)
 * =============================================================================
 * Everything goes to the root Docker helper (services/vessels.js). Reading:
 * anyone signed in. Changing: admins (start / stop / restart / pull); making
 * or removing containers and images: admins + a fresh sign-in step; a risky
 * container or a command inside one: + the SERVER code (the helper checks).
 * Every change is audited (console.vessels.action).
 *
 * STACKS: a compose.yaml in a LOCAL site's folder (the folder comes from the
 * site record — never from the request): GET /stacks, POST /stacks/:siteId
 * { op: up | down | pull | restart, code? }, GET /stacks/:siteId/logs.
 *
 * OTHER SERVERS (Phase 18b): every call takes ?on=<agentId> → that server's
 * Go agent does it (services/vessels.js), with THAT AGENT's code where the
 * helper wants the server code; stacks are then the agent's sites.
 *   GET  /servers                        this server + Go agents, allowed?
 *   POST /servers/:agentId/allow  { code }   allow Vessels there   ADMIN + step-up
 *   POST /servers/:agentId/disallow { code } take it away          ADMIN
 * =============================================================================
 */

const express = require('express');
const audit = require('../utils/audit');
const { requireAdmin, requireStepUp } = require('../middleware/auth');
const vessels = require('../services/vessels');

const router = express.Router();
const { ObjectId } = require('mongodb');

/** ?on=<agentId> → that agent's server ('' / missing → this server). */
router.use((req, res, next) => {
  const on = String(req.query.on || '');
  if (on && !ObjectId.isValid(on)) return res.status(400).json({ error: 'Bad server.' });
  req.vesselsOn = on || null; // NOT req.on — that is the request's own event method
  return next();
});
const who = (req) => req.session.user.username;
const id = (x) => encodeURIComponent(String(x || ''));
const wrap = (fn) => (req, res, next) =>
  Promise.resolve(fn(req))
    .then((out) => res.json(out))
    .catch((err) => (err.status ? res.status(err.status).json({ error: err.message, code: err.code, ...(err.risky ? { risky: err.risky } : {}) }) : next(err)));
const act = (what, fn) =>
  wrap(async (req) => {
    try {
      const out = await fn(req);
      audit.event('console.vessels.action', req, { target: req.params.id || req.body?.image || req.body?.spec?.name || '', message: `${what}${req.vesselsOn ? ` (on agent ${req.vesselsOn})` : ''}` });
      return out;
    } catch (err) {
      audit.event('console.vessels.action', req, { target: req.params.id || '', message: `REFUSED ${what}: ${err.message}`.slice(0, 300), severity: 'medium' });
      throw err;
    }
  });
const H = (method, path, req, json) => vessels.helper(method, path, { json, user: who(req), on: req.vesselsOn });

// ---- which servers (Phase 18b) ----------------------------------------------------------
router.get('/servers', wrap(async () => ({ servers: await vessels.servers() })));
// The agent's own code is the confirmation (as for every approval on an agent).
router.post('/servers/:agentId/allow', requireAdmin, act('allow Vessels', (req) => vessels.allowOn(req.params.agentId, req.body?.code, who(req))));
router.post('/servers/:agentId/disallow', requireAdmin, act('disallow Vessels', (req) => vessels.disallowOn(req.params.agentId, req.body?.code, who(req))));

router.get(
  '/status',
  wrap(async (req) => {
    if (req.vesselsOn) return { unavailable: null, ...(await H('GET', '/status', req)) };
    const why = vessels.unavailable();
    const ops = require('../services/ops');
    // No Docker helper yet, but the ops helper is here → Docker can be installed from Vessels.
    return { unavailable: why, canInstall: Boolean(why) && !require('../config/env').container && ops.helperUp(), ...(why ? {} : await vessels.helper('GET', '/status')) };
  }),
);
// Install Docker Engine + the Docker helper (the ops helper runs docker-install.sh; server code).
router.post(
  '/install',
  requireAdmin,
  requireStepUp,
  act('install Docker', async (req) => {
    const ops = require('../services/ops');
    const r = await ops.helper('POST', '/docker/install', { json: { code: req.body?.code }, user: who(req) });
    const rec = await ops.record('docker-install', r.unit, who(req), { job: 'Install Docker (Vessels)' });
    return { runId: String(rec._id) };
  }),
);
router.get('/containers', wrap((req) => H('GET', '/containers', req)));
router.get('/containers/:id', wrap((req) => H('GET', `/containers/${id(req.params.id)}`, req)));
router.get('/containers/:id/logs', wrap((req) => H('GET', `/containers/${id(req.params.id)}/logs?tail=${Number(req.query.tail) || 200}`, req)));
router.get('/containers/:id/stats', wrap((req) => H('GET', `/containers/${id(req.params.id)}/stats`, req)));
for (const verb of ['start', 'stop', 'restart']) router.post(`/containers/:id/${verb}`, requireAdmin, act(verb, (req) => H('POST', `/containers/${id(req.params.id)}/${verb}`, req)));
router.delete('/containers/:id', requireAdmin, requireStepUp, act('remove container', (req) => H('DELETE', `/containers/${id(req.params.id)}`, req)));
router.post('/containers', requireAdmin, requireStepUp, act('create container', (req) => H('POST', '/containers', req, { spec: req.body?.spec, code: req.body?.code || undefined })));
router.post('/containers/:id/exec', requireAdmin, act('run a command', (req) => H('POST', `/containers/${id(req.params.id)}/exec`, req, { cmd: req.body?.cmd, code: req.body?.code })));
router.get('/images', wrap((req) => H('GET', '/images', req)));
router.post('/images/pull', requireAdmin, act('pull image', (req) => H('POST', '/images/pull', req, { image: req.body?.image })));
router.delete('/images/:id', requireAdmin, requireStepUp, act('remove image', (req) => H('DELETE', `/images/${id(req.params.id)}`, req)));
router.get('/volumes', wrap((req) => H('GET', '/volumes', req)));

// ---- compose stacks (a site's compose.yaml) ----------------------------------------------
const db = require('../config/db');
/** The sites on the server being looked at: local ones, or that agent's. */
const sitesHere = (req) => (req.vesselsOn ? { location: 'agent', agentId: req.vesselsOn } : { location: 'local' });
async function siteDir(siteId, req) {
  if (!ObjectId.isValid(String(siteId))) throw Object.assign(new Error('No such site.'), { status: 404 });
  const s = await db.getClient().db().collection('sites').findOne({ _id: new ObjectId(String(siteId)), ...sitesHere(req) }, { projection: { root: 1, name: 1 } });
  if (!s) throw Object.assign(new Error('No such site on this server.'), { status: 404 });
  return s;
}
router.get(
  '/stacks',
  wrap(async (req) => {
    const sites = await db.getClient().db().collection('sites').find(sitesHere(req), { projection: { root: 1, name: 1 } }).toArray();
    const stacks = [];
    for (const s of sites) {
      try {
        stacks.push({ siteId: String(s._id), site: s.name, ...(await H('GET', `/compose?dir=${encodeURIComponent(s.root)}`, req)) });
      } catch (err) {
        // 404 = no compose file; on an agent, 403 = the site isn't approved there (no stack to show).
        if (err.status !== 404 && !(req.vesselsOn && err.code === 'NOT_APPROVED')) stacks.push({ siteId: String(s._id), site: s.name, dir: s.root, error: err.message });
      }
    }
    return { stacks };
  }),
);
router.get(
  '/stacks/:siteId/logs',
  wrap(async (req) => {
    const s = await siteDir(req.params.siteId, req);
    return H('GET', `/compose/logs?dir=${encodeURIComponent(s.root)}&tail=${Number(req.query.tail) || 200}${req.query.service ? `&service=${encodeURIComponent(String(req.query.service))}` : ''}`, req);
  }),
);
router.post(
  '/stacks/:siteId',
  requireAdmin,
  requireStepUp,
  act('compose stack', async (req) => {
    const s = await siteDir(req.params.siteId, req);
    return { ...(await H('POST', '/compose', req, { dir: s.root, op: req.body?.op, code: req.body?.code || undefined })), auditNote: `${req.body?.op} ${s.name}` };
  }),
);
router.get('/networks', wrap((req) => H('GET', '/networks', req)));

module.exports = router;
