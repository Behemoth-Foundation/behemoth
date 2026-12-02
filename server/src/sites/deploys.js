/**
 * =============================================================================
 * sites/deploys.js — A site's deployment configs (the Deploy app → Sites)
 * =============================================================================
 * A DEPLOY CONFIG says how to deploy one site: run THIS script (yours — .sh,
 * .py, anything executable with a #! line) as THIS user, from THIS folder:
 *
 *   site.deploy[] = { id, name, script, cwd, user, timeoutMin, env: { K: v },
 *                     healthUrl, createdBy/At, updatedBy/At }
 *
 * Three steps, on purpose:
 *   1. SAVE (admin + 2FA step-up) — stored here, in Behemoth's database.
 *   2. APPROVE (a "Behemoth server actions" code) — the ROOT ops helper checks
 *      the script (owner, permissions — ops-helper/helper.js) and copies the
 *      config into its root-only allow-list.
 *   3. RUN (a server code) — the helper runs the APPROVED copy from its
 *      allow-list (never what Behemoth sends), as its own systemd unit; the
 *      log streams into the Deploy app's History. After it finishes, the
 *      config's health URL (if any) is checked.
 * Editing a saved config doesn't change what runs until it's approved again:
 * status() compares a fingerprint of the config here with the one the helper
 * stored ("approved" | "changed" — re-approve | "not approved").
 *
 * A site on ANOTHER server (location 'agent'): the same three steps, but its
 * Behemoth agent does them — approving / running / removing needs the
 * AGENT's code ("Behemoth agent: <server>" in the authenticator), and the
 * fingerprints are agents/hash.js deployHash.
 *
 * Secrets don't belong in `env` (it's stored in plain text here and in the
 * allow-list) — use the site's own .env (Environment Manager) for those.
 * =============================================================================
 */

const crypto = require('node:crypto');
const { ObjectId } = require('mongodb');
const db = require('../config/db');
const ops = require('../services/ops');
const agents = require('../agents');
const { deployHash, deployToEntry } = require('../agents/hash');

const col = () => db.getClient().db().collection('sites');
const httpError = (status, message, code) => Object.assign(new Error(message), { status, code });

const USER_RE = /^[a-z_][a-z0-9_-]{0,31}$/;
const ENV_KEY_RE = /^[A-Z_][A-Z0-9_]{0,63}$/;
const MAX_CONFIGS = 10;

/**
 * Fingerprint of a config — MUST match ops-helper/helper.js sentHash (the
 * helper stores it at approval; equal = what's approved is what's here).
 */
const configHash = (t) =>
  crypto
    .createHash('sha256')
    .update(JSON.stringify([String(t.script || ''), String(t.cwd || ''), String(t.user || ''), Math.round(Number(t.timeoutMin) || 30), Object.entries(t.env || {}).map(([k, v]) => [k, String(v)]).sort()]))
    .digest('hex')
    .slice(0, 16);

/** What the browser sent → a clean config (the helper re-checks the script on the server). */
function normalise(b) {
  const name = String(b?.name ?? '').trim().slice(0, 60);
  if (!name) throw httpError(400, 'Give the deploy a name (e.g. "Production").');
  const script = String(b.script ?? '').trim();
  if (!script.startsWith('/') || script.includes('\0')) throw httpError(400, 'Script: the absolute path of your deploy script (e.g. /var/www/shop/deploy.sh).');
  const cwd = String(b.cwd ?? '').trim();
  if (cwd && !cwd.startsWith('/')) throw httpError(400, 'Working folder: an absolute path (empty = the script\'s folder).');
  const user = String(b.user ?? '').trim();
  if (!USER_RE.test(user)) throw httpError(400, 'Run as: a Linux user name (e.g. www-data or the site\'s own user).');
  const timeoutMin = Math.round(Number(b.timeoutMin) || 30);
  if (timeoutMin < 1 || timeoutMin > 240) throw httpError(400, 'Time limit: 1 to 240 minutes.');
  const env = {};
  for (const [k, v] of Object.entries(b.env || {})) {
    const key = String(k).trim();
    if (!key) continue;
    if (!ENV_KEY_RE.test(key)) throw httpError(400, `Environment: "${key}" isn't a valid name (A-Z, 0-9, _).`);
    const val = String(v ?? '');
    if (val.length > 500 || /[\r\n\0]/.test(val)) throw httpError(400, `Environment: ${key}'s value must be one line (max 500 characters).`);
    env[key] = val;
  }
  if (Object.keys(env).length > 30) throw httpError(400, 'Environment: at most 30 variables.');
  // The root helpers refuse names that change which programs / files run
  // (BASH_ENV, LD_PRELOAD, PATH, GIT_*…) — say so here already, when saving.
  // The rule itself lives in agent/lib/allow.js (riskyEnv), same as the ops helper's.
  const { riskyEnv } = require('../../../agent/lib/allow');
  const risky = Object.keys(env).find(riskyEnv);
  if (risky) throw httpError(400, `Environment: ${risky} can't be set for a deploy — it changes which programs or files run (set it inside the script instead).`);
  let healthUrl = String(b.healthUrl ?? '').trim();
  if (healthUrl) {
    try {
      const u = new URL(healthUrl);
      if (!['http:', 'https:'].includes(u.protocol)) throw new Error();
      healthUrl = u.href;
    } catch {
      throw httpError(400, 'Health check after deploying: a full http(s) address.');
    }
  }
  return { name, script, cwd, user, timeoutMin, env, healthUrl };
}

async function siteDoc(siteId) {
  if (!ObjectId.isValid(String(siteId))) throw httpError(404, 'No such site.');
  const s = await col().findOne({ _id: new ObjectId(String(siteId)) });
  if (!s) throw httpError(404, 'No such site.');
  return s;
}

function findConfig(site, deployId) {
  const d = (site.deploy || []).find((x) => x.id === String(deployId));
  if (!d) throw httpError(404, 'No such deploy config.');
  return d;
}

// -----------------------------------------------------------------------------
// Saving (admin + step-up — routes/sites.js)
// -----------------------------------------------------------------------------
async function add(siteId, body, by) {
  const s = await siteDoc(siteId);
  if ((s.deploy || []).length >= MAX_CONFIGS) throw httpError(400, `At most ${MAX_CONFIGS} deploy configs per site.`);
  const d = { id: new ObjectId().toHexString(), ...normalise(body), createdBy: by, createdAt: new Date(), updatedBy: by, updatedAt: new Date() };
  if ((s.deploy || []).some((x) => x.name === d.name)) throw httpError(409, 'This site already has a deploy config with that name.');
  await col().updateOne({ _id: s._id }, { $push: { deploy: d } });
  return d;
}

async function update(siteId, deployId, body, by) {
  const s = await siteDoc(siteId);
  const old = findConfig(s, deployId);
  const d = { ...old, ...normalise(body), updatedBy: by, updatedAt: new Date() };
  if ((s.deploy || []).some((x) => x.id !== old.id && x.name === d.name)) throw httpError(409, 'This site already has a deploy config with that name.');
  await col().updateOne({ _id: s._id, 'deploy.id': old.id }, { $set: { 'deploy.$': d } });
  return d;
}

/** Remove the config here. (Its allow-list entry is removed with a server code — remove().) */
async function forget(siteId, deployId) {
  const s = await siteDoc(siteId);
  const d = findConfig(s, deployId);
  await col().updateOne({ _id: s._id }, { $pull: { deploy: { id: d.id } } });
  return d;
}

// -----------------------------------------------------------------------------
// Status + the helper's actions (a server code each — routes/ops.js)
// -----------------------------------------------------------------------------

/**
 * Every site's configs with their approval status, last run and whether the
 * ops helper is there at all. status: approved | changed | not_approved.
 */
async function overview() {
  const sites = await col().find({}, { projection: { name: 1, domain: 1, deploy: 1, location: 1, agentId: 1 } }).sort({ name: 1 }).toArray();
  const agentList = sites.some((s) => s.location === 'agent') ? await agents.list() : [];
  const agentById = new Map(agentList.map((a) => [a.id, a]));
  let approved = [];
  let helper = { available: false };
  if (ops.helperUp()) {
    try {
      approved = (await ops.helper('GET', '/deploy-targets')).targets || [];
      helper = { available: true };
    } catch (err) {
      helper = { available: false, reason: err.message };
    }
  } else helper = { available: false, reason: "The ops helper isn't running here (deploy.sh installs it on the server)." };
  const byId = new Map(approved.map((t) => [t.id, t]));
  const runs = await db
    .getClient()
    .db()
    .collection('opsRuns')
    .aggregate([{ $match: { kind: 'site-deploy' } }, { $sort: { startedAt: -1 } }, { $group: { _id: '$deployId', last: { $first: '$$ROOT' } } }])
    .toArray();
  const lastRun = new Map(runs.map((r) => [r._id, { id: String(r.last._id), status: r.last.status, startedAt: r.last.startedAt, by: r.last.by, health: r.last.health || null }]));
  return {
    helper,
    sites: sites.map((s) => {
      // On another server: approvals live on its agent (reported with every poll).
      if (s.location === 'agent') {
        const ag = agentById.get(String(s.agentId));
        return {
          id: String(s._id),
          name: s.name,
          domain: s.domain || '',
          agent: ag ? { id: ag.id, name: ag.name, online: ag.online } : { id: s.agentId, name: '(removed)', online: false },
          deploys: (s.deploy || []).map((d) => {
            const ap = ag ? agents.approvalOf(ag, d.id, deployHash(deployToEntry(s, d))) : { status: 'not_approved' };
            return { ...d, status: ap.status, approvedBy: ap.approvedBy || null, approvedAt: ap.approvedAt || null, lastRun: lastRun.get(d.id) || null };
          }),
        };
      }
      return {
      id: String(s._id),
      name: s.name,
      domain: s.domain || '',
      deploys: (s.deploy || []).map((d) => {
        const a = byId.get(d.id);
        const status = !a ? 'not_approved' : a.sentHash === configHash(d) ? 'approved' : 'changed';
        return { ...d, status, approvedBy: a?.approvedBy || null, approvedAt: a?.approvedAt || null, lastRun: lastRun.get(d.id) || null };
      }),
      };
    }),
  };
}

/** Send the config to the helper for approval (it checks the script, then writes its allow-list). */
async function approve(siteId, deployId, code, by) {
  const s = await siteDoc(siteId);
  const d = findConfig(s, deployId);
  if (s.location === 'agent') {
    await agents.send(s.agentId, 'approve', { entry: deployToEntry(s, d), code }, { by });
    return { site: s.name, name: d.name };
  }
  await ops.helper('POST', '/deploy-target/approve', { json: { code, target: { id: d.id, siteId: String(s._id), name: `${s.name} — ${d.name}`, script: d.script, cwd: d.cwd, user: d.user, timeoutMin: d.timeoutMin, env: d.env } }, user: by });
  return { site: s.name, name: d.name };
}

/** Run the APPROVED copy (refused if this one was changed since — approve it again first). */
async function run(siteId, deployId, code, by) {
  const s = await siteDoc(siteId);
  const d = findConfig(s, deployId);
  if (s.location === 'agent') return runOnAgent(s, d, code, by);
  const approved = ((await ops.helper('GET', '/deploy-targets')).targets || []).find((t) => t.id === d.id);
  if (!approved) throw httpError(409, 'Approve this deploy config first (it needs a server code once).', 'NOT_APPROVED');
  if (approved.sentHash !== configHash(d)) throw httpError(409, 'This config was changed since it was approved — approve it again so the server runs what you see.', 'CHANGED');
  const r = await ops.helper('POST', '/site-deploy', { json: { code, id: d.id }, user: by });
  return ops.record('site-deploy', r.unit, by, { siteId: String(s._id), deployId: d.id, job: `${s.name} — ${d.name}`, healthUrl: d.healthUrl || null });
}

/** A deploy on another server: the record first (its agent fills in the log), then the agent. */
async function runOnAgent(s, d, code, by) {
  const ag = await agents.get(s.agentId);
  const ap = ag ? agents.approvalOf(ag, d.id, deployHash(deployToEntry(s, d))) : { status: 'not_approved' };
  if (ap.status === 'not_approved') throw httpError(409, 'Approve this deploy config on its server first (it needs the agent\'s code once).', 'NOT_APPROVED');
  if (ap.status === 'changed') throw httpError(409, 'This config was changed since it was approved — approve it again so the server runs what you see.', 'CHANGED');
  const rec = await ops.record('site-deploy', 'agent', by, { siteId: String(s._id), deployId: d.id, agentId: String(s.agentId), job: `${s.name} — ${d.name}`, healthUrl: d.healthUrl || null, lines: [] });
  try {
    const r = await agents.send(s.agentId, 'deploy.run', { id: d.id, code, runId: String(rec._id) }, { by });
    await db.getClient().db().collection('opsRuns').updateOne({ _id: rec._id }, { $set: { unit: r.unit } });
    return { ...rec, unit: r.unit };
  } catch (err) {
    await db.getClient().db().collection('opsRuns').deleteOne({ _id: rec._id });
    throw err;
  }
}

/** Take it off the server's allow-list (and, with forgetToo, out of Behemoth). */
async function remove(siteId, deployId, code, by, { forgetToo = false } = {}) {
  const s = await siteDoc(siteId);
  const d = findConfig(s, deployId);
  if (s.location === 'agent') await agents.send(s.agentId, 'remove', { id: d.id, code }, { by });
  else if (ops.helperUp()) await ops.helper('POST', '/deploy-target/remove', { json: { code, id: d.id }, user: by });
  if (forgetToo) await forget(siteId, deployId);
  return { site: s.name, name: d.name };
}

module.exports = { add, update, forget, overview, approve, run, remove, configHash, normalise };
