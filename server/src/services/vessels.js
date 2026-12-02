/**
 * =============================================================================
 * services/vessels.js — Vessels (the Docker app) ↔ the root Docker helper
 * =============================================================================
 * Behemoth NEVER touches Docker's socket (that would be root). It asks the
 * Docker helper (docker-helper/helper.js, root) on its own Unix socket,
 * which passes on a checked subset of Docker's API; risky containers and
 * running commands inside one need the SERVER code (checked by the ops
 * helper). Socket: BEHEMOTH_DOCKER_SOCKET, else /run/behemoth-docker/
 * docker.sock on a real server; unset in development.
 *
 * ON AN AGENT'S SERVER (Phase 18b): the same calls go to that server's Go
 * agent instead (helper(…, { on: agentId }) → its `docker` command,
 * agent-go/docker.go) — the same API and the same rules (docker_rules.go =
 * docker-helper/rules.js), with THAT AGENT's code where the helper wants the
 * server code. Docker there is off until someone allows it with the agent's
 * code (allowOn → a "docker" entry on its allow-list).
 *   servers()            this server + every Go agent on Linux, with whether
 *                        Vessels may use Docker there
 *   allowOn / disallowOn (agent code)
 * =============================================================================
 */

const fs = require('node:fs');
const http = require('node:http');
const config = require('../config/env');

const httpError = (status, message, code) => Object.assign(new Error(message), { status, code });
const socket = () => process.env.BEHEMOTH_DOCKER_SOCKET || (config.isProduction && !config.container ? '/run/behemoth-docker/docker.sock' : '');
const up = () => Boolean(socket()) && fs.existsSync(socket());

/** Why Vessels can't work here (or null). */
function unavailable() {
  if (config.container) return 'Vessels needs Behemoth on a real server — inside a container, reaching Docker would mean root on the host.';
  if (!up()) return "The Docker helper isn't running here. On a server: install Docker, then run deploy.sh again (it adds behemoth-docker).";
  return null;
}

function helper(method, route, { json, user, timeout = 120_000, on = null } = {}) {
  if (on) return agents().send(on, 'docker', { method, path: route, ...(json ? { body: json } : {}) }, { by: user || '?', timeoutMs: timeout });
  return new Promise((resolve, reject) => {
    const why = unavailable();
    if (why) return reject(httpError(503, why, 'NO_DOCKER_HELPER'));
    const data = json ? JSON.stringify(json) : null;
    const req = http.request({ socketPath: socket(), method, path: route, timeout, headers: { 'X-Behemoth-User': user || '?', ...(data ? { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(data) } : {}) } }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => {
        let body = {};
        try {
          body = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}');
        } catch {
          /* keep {} */
        }
        if (res.statusCode >= 400) return reject(Object.assign(httpError(res.statusCode, body.error || 'Docker helper error.', body.code), body.risky ? { risky: body.risky } : {}));
        return resolve(body);
      });
    });
    req.on('timeout', () => req.destroy(httpError(504, 'The Docker helper took too long.')));
    req.on('error', () => reject(httpError(503, "The Docker helper isn't answering — check: systemctl status behemoth-docker", 'NO_DOCKER_HELPER')));
    req.end(data || undefined);
  });
}

// -----------------------------------------------------------------------------
// Tie-ins (Phase 18): Sites, Uptime, Updates and Backups use these.
// -----------------------------------------------------------------------------
/** A container's state (by name or id) → { running, status, health, exitCode, restarting }. */
async function containerState(name, user = 'behemoth') {
  const i = await helper('GET', `/containers/${encodeURIComponent(String(name))}`, { user, timeout: 20_000 });
  const st = i.state || {};
  return { name: i.name, running: Boolean(st.Running), status: st.Status || 'unknown', health: st.Health?.Status || null, exitCode: st.ExitCode ?? null, restarting: Boolean(st.Restarting) };
}

/** The compose stack in a LOCAL site's folder, or null when it has none. */
async function siteStack(site, user = 'behemoth') {
  if (!site?.root) return null;
  try {
    return await helper('GET', `/compose?dir=${encodeURIComponent(site.root)}`, { user, timeout: 60_000 });
  } catch (err) {
    if (err.status === 404) return null;
    throw err;
  }
}

/**
 * Restart a site whose process kind is `docker` (after its .env was saved).
 * Env values are fixed when a container is CREATED, so a plain restart
 * doesn't read a changed .env:
 *   - the site's folder has a compose stack → `docker compose up -d`
 *     recreates exactly the services whose settings (env_file included)
 *     changed. A stack with risky settings needs the server code → refused
 *     here with NEEDS_CODE (the person runs it from Vessels → Stacks).
 *   - otherwise → `docker restart <name>`; the message says that only an app
 *     that reads the .env from a mounted folder sees the change.
 * → { how: 'compose' | 'restart', message }
 */
async function restartSite(site, user) {
  const stack = await siteStack(site, user);
  if (stack) {
    await helper('POST', '/compose', { json: { dir: site.root, op: 'up' }, user, timeout: 15 * 60_000 });
    return { how: 'compose', message: `Ran docker compose up for ${stack.project} — services whose settings changed were recreated with the new .env.` };
  }
  await helper('POST', `/containers/${encodeURIComponent(site.process.name)}/restart`, { user, timeout: 60_000 });
  return { how: 'restart', message: `Restarted container "${site.process.name}". A container keeps the environment it was CREATED with — if it gets its settings from --env-file (not a mounted .env), recreate it in Vessels.` };
}

// -----------------------------------------------------------------------------
// Agent servers (Phase 18b)
// -----------------------------------------------------------------------------
const agents = () => require('../agents');
const hash = () => require('../agents/hash');
const { ObjectId } = require('mongodb');

/** Is Vessels allowed on that agent (its "docker" entry approved, fingerprint as sent)? */
function allowedOn(agent) {
  return agents().approvalOf(agent, hash().dockerEntryId(agent.id), hash().dockerHash()).status === 'approved';
}

/** Where Vessels can work: this server (unless in a container) + Go agents on Linux. */
async function servers() {
  const list = [];
  if (!config.container) list.push({ id: '', name: 'This server', local: true, unavailable: unavailable() });
  const hostAgent = await require('../agents/host')
    .active()
    .catch(() => null);
  for (const a of await agents().list()) {
    if (a.flavor !== 'go' || !String(a.platform || '').startsWith('linux-')) continue;
    list.push({ id: a.id, name: a.name, online: a.online, allowed: allowedOn(a), host: hostAgent?.agentId === a.id || undefined });
  }
  // In Docker, Behemoth's own host comes first.
  return list.sort((x, y) => Boolean(y.host) - Boolean(x.host));
}

async function agentFor(agentId) {
  const a = ObjectId.isValid(String(agentId)) ? await agents().get(agentId) : null;
  if (!a) throw httpError(404, 'No such agent.');
  if (a.flavor !== 'go' || !String(a.platform || '').startsWith('linux-')) throw httpError(400, `"${a.name}" needs the Go agent on Linux for Vessels.`);
  return a;
}

/** Allow Vessels on that server: a "docker" entry on its allow-list (its code). */
async function allowOn(agentId, code, by) {
  const a = await agentFor(agentId);
  const entry = hash().dockerToEntry(a.id);
  const r = await agents().send(a.id, 'approve', { entry, code }, { by });
  // Record the agent's answer now (its next poll confirms it) — as agents/host.js does.
  const col = require('../config/db').getClient().db().collection('agents');
  await col.updateOne({ _id: new ObjectId(a.id) }, { $pull: { allow: { id: entry.id } } });
  await col.updateOne({ _id: new ObjectId(a.id) }, { $push: { allow: { id: entry.id, kind: 'docker', name: entry.name, hash: String(r?.hash || ''), approvedBy: `behemoth:${by}`, approvedAt: new Date().toISOString() } } });
  return { name: a.name, auditNote: `Vessels allowed on ${a.name}` };
}

async function disallowOn(agentId, code, by) {
  const a = await agentFor(agentId);
  const id = hash().dockerEntryId(a.id);
  await agents().send(a.id, 'remove', { id, code }, { by });
  await require('../config/db').getClient().db().collection('agents').updateOne({ _id: new ObjectId(a.id) }, { $pull: { allow: { id } } });
  return { name: a.name, auditNote: `Vessels no longer allowed on ${a.name}` };
}

module.exports = { helper, unavailable, up, containerState, siteStack, restartSite, servers, allowOn, disallowOn, allowedOn };
