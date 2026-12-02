/**
 * =============================================================================
 * agents/host.js — "This agent's server is Behemoth's host" (Phase 18b)
 * =============================================================================
 * Behemoth in Docker can't reach the server it runs on — on purpose. The
 * host-only apps (Services, Ubuntu updates + reboot, the host firewall) were
 * hidden. Install the GO agent on the Docker host, press "Behemoth's host"
 * on it in the Agents app (with THAT AGENT's code — it writes a "host" entry
 * to the agent's own allow-list, agent-go/host.go), and those apps work
 * again, through the agent:
 *   Services   systemd units → host.services / host.service (agent code)
 *   Updates    Ubuntu updates + reboot → host.updates / host.upgrade
 *   Firewall   the SOC's network blocks also go to the host's firewall
 *              (soc/firewalls.js — the agent's firewall.block)
 *
 *   get()            → { agentId, name, online, approved, flavor } | null
 *   active()         the host agent, ONLY when Behemoth is in a container
 *                    and the entry is approved on it (else null)
 *   set(id, code)    approve the entry on that agent + remember it
 *   clear(code)      take the entry off the agent + forget it
 *   send(type, args) a host.* command to the host agent (or 409)
 * Kept in behemothSettings { _id: 'hostAgent', agentId }.
 * =============================================================================
 */

const db = require('../config/db');
const config = require('../config/env');
const { hostHash, hostToEntry } = require('./hash');

const httpError = (status, message, code) => Object.assign(new Error(message), { status, code });
const { ObjectId } = require('mongodb');

const col = () => db.getClient().db().collection('behemothSettings');
const agentsCol = () => db.getClient().db().collection('agents');
const agents = () => require('./index');

/** The chosen host agent + whether its "host" entry is really approved on it. */
async function get() {
  const doc = await col().findOne({ _id: 'hostAgent' });
  if (!doc?.agentId) return null;
  const a = await agents().get(doc.agentId);
  if (!a) return { agentId: doc.agentId, name: null, online: false, approved: false, missing: true };
  const approved = agents().approvalOf(a, String(a.id), hostHash()).status === 'approved';
  return { agentId: a.id, name: a.name, online: a.online, approved, flavor: a.flavor, platform: a.platform, setBy: doc.setBy, setAt: doc.setAt };
}

/**
 * The host agent the host-only apps use — or null. Only in a container: on
 * a real server Behemoth has its own root helpers for the same things.
 */
async function active() {
  if (!config.container) return null;
  const h = await get();
  return h?.approved ? h : null;
}

async function set(agentId, code, by) {
  if (!config.container) throw httpError(400, 'Behemoth runs on this server itself — it manages it through its own root helpers. A host agent is only for Behemoth in Docker.');
  const a = await agents().get(agentId);
  if (!a) throw httpError(404, 'No such agent.');
  if (a.flavor !== 'go' || !String(a.platform || '').startsWith('linux-')) throw httpError(400, `"${a.name}" needs the Go agent on Linux (Agents app → Update switches it).`);
  const r = await agents().send(a.id, 'approve', { entry: hostToEntry(a), code }, { by });
  // The agent reports its allow-list with its next poll (up to ~25 s) — take
  // its answer now, so the apps come back at once (the poll then confirms it).
  await agentsCol().updateOne({ _id: new ObjectId(a.id) }, { $pull: { allow: { id: a.id } } });
  await agentsCol().updateOne({ _id: new ObjectId(a.id) }, { $push: { allow: { id: a.id, kind: 'host', name: "Behemoth's host", hash: String(r?.hash || ''), approvedBy: `behemoth:${by}`, approvedAt: new Date().toISOString() } } });
  await col().updateOne({ _id: 'hostAgent' }, { $set: { agentId: a.id, setBy: by, setAt: new Date() } }, { upsert: true });
  // The host's firewall is a network target now: give it the blocks already in force.
  require('../soc/firewalls')
    .sync(`agent:${a.id}`)
    .catch(() => {});
  return { name: a.name, agentId: a.id, auditNote: "made Behemoth's host" };
}

async function clear(code, by) {
  const doc = await col().findOne({ _id: 'hostAgent' });
  if (!doc?.agentId) throw httpError(404, 'No agent is Behemoth\'s host.');
  const a = await agents().get(doc.agentId);
  // The agent still holding the entry is what grants the power — take it off there first.
  if (a) {
    await agents().send(a.id, 'remove', { id: a.id, code }, { by });
    await agentsCol().updateOne({ _id: new ObjectId(a.id) }, { $pull: { allow: { id: a.id } } }); // as its next poll will say
  }
  await col().deleteOne({ _id: 'hostAgent' });
  return { name: a?.name || doc.agentId, auditNote: "no longer Behemoth's host" };
}

/** A host.* command to the host agent. */
async function send(type, args, { by = '?', timeoutMs } = {}) {
  const h = await active();
  if (!h) throw httpError(409, 'Behemoth runs in Docker and no host agent is set up (Agents app → "Behemoth\'s host").', 'NO_HOST');
  return agents().send(h.agentId, type, args, { by, ...(timeoutMs ? { timeoutMs } : {}) });
}

module.exports = { get, active, set, clear, send };
