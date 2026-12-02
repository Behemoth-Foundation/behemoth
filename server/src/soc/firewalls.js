/**
 * =============================================================================
 * soc/firewalls.js — Where a SOC "network" block is enforced
 * =============================================================================
 * The SOC blocks an address ONCE; every site's chosen firewall enforces it.
 * A site's firewall mode (Sites app → the site → Firewall):
 *
 *   behemoth    the site's own server firewall:
 *                 on this server    → UFW (behemoth-fw — always used anyway)
 *                 on another server → that server's Behemoth agent (nftables
 *                                     set / UFW, agent/lib/firewall.js)
 *   feed        the site's firewall PULLS Behemoth's block list
 *               (/feed/blocklist.txt — Palo Alto EDL, FortiGate threat feed,
 *               pfSense / OPNsense URL table…). Nothing to push.
 *   cloudflare  a Cloudflare IP list (soc/cloudflare.js) + one WAF rule
 *   none        nothing
 *
 * networkTargets() → every place a network block goes besides the app list:
 *   'ufw'                 this server (unless Behemoth runs in a container)
 *   'agent:<agentId>'     in a container with a HOST AGENT (agents/host.js,
 *                         Phase 18b): the host's own firewall, through it —
 *                         what 'ufw' is on a real server
 *   'agent:<agentId>'     each agent hosting a site in mode "behemoth"
 *   'cf:<account>:<list>' each Cloudflare list a site uses
 * Each target: { key, label, block(ip, hours, reason) → { ok, error? },
 * unblock(ip) → { ok, error? } }. Several sites sharing one agent / list
 * = one target. A new target gets the blocks already in force (sync()).
 * =============================================================================
 */

const config = require('../config/env');
const db = require('../config/db');
const secretBox = require('../utils/secretBox');
const log = require('../utils/logger')('soc');

const MODES = ['none', 'behemoth', 'feed', 'cloudflare'];
const sitesCol = () => db.getClient().db().collection('sites');

const agentsMod = () => require('../agents');
const cloudflare = () => require('./cloudflare');

const asResult = (p) => p.then((r) => ({ ok: true, ...(r || {}) })).catch((err) => ({ ok: false, error: String(err.message).slice(0, 300) }));

function localTarget() {
  const response = require('./response');
  return {
    key: 'ufw',
    label: 'UFW (this server)',
    block: (ip) => response.ufw(['block', ip]),
    unblock: (ip) => response.ufw(['unblock', ip]),
  };
}

function agentTarget(agentId, name) {
  return {
    key: `agent:${agentId}`,
    label: `firewall on ${name}`,
    // The agent's blocks end by themselves (nftables timeouts); "until
    // unblocked" = its longest, 30 days (the SOC's sweep / unblock remove it).
    block: (ip, hours, reason) => asResult(agentsMod().send(agentId, 'firewall.block', { ip, minutes: hours ? Math.round(hours * 60) : 30 * 1440, reason }, { by: 'SOC' })),
    unblock: (ip) => asResult(agentsMod().send(agentId, 'firewall.unblock', { ip }, { by: 'SOC' })),
  };
}

function cloudflareTarget(cf) {
  const cfg = { accountId: cf.accountId, listId: cf.listId, token: secretBox.open(cf.token) };
  return {
    key: `cf:${cf.accountId}:${cf.listId}`,
    label: `Cloudflare list ${cf.listName || cf.listId}`,
    block: (ip, _hours, reason) => asResult(cloudflare().add(cfg, ip, `Behemoth SOC: ${reason || ''}`)),
    unblock: (ip) => asResult(cloudflare().remove(cfg, ip)),
  };
}

/** Every network target right now (from the sites' firewall settings). */
async function networkTargets() {
  const out = new Map();
  if (!config.container) out.set('ufw', localTarget());
  else {
    // Behemoth in Docker: the server it runs on is protected through its host agent.
    const h = await require('../agents/host')
      .active()
      .catch(() => null);
    if (h) {
      const t = agentTarget(h.agentId, `${h.name} (Behemoth's host)`);
      out.set(t.key, t);
    }
  }
  const sites = await sitesCol().find({ 'firewall.mode': { $in: ['behemoth', 'cloudflare'] } }, { projection: { name: 1, location: 1, agentId: 1, firewall: 1 } }).toArray();
  const agentNames = sites.some((s) => s.location === 'agent') ? new Map((await agentsMod().list()).map((a) => [a.id, a.name])) : new Map();
  for (const s of sites) {
    if (s.firewall.mode === 'behemoth' && s.location === 'agent' && s.agentId) {
      const t = agentTarget(String(s.agentId), agentNames.get(String(s.agentId)) || 'its server');
      out.set(t.key, t);
    }
    if (s.firewall.mode === 'cloudflare' && s.firewall.cloudflare?.token) {
      const t = cloudflareTarget(s.firewall.cloudflare);
      out.set(t.key, t);
    }
  }
  return [...out.values()];
}

/** A target by key (for unblocks / expiry of blocks made earlier). */
async function targetByKey(key) {
  if (key === 'ufw') return config.container ? null : localTarget();
  const found = (await networkTargets()).find((t) => t.key === key);
  if (found) return found;
  // The site may have switched away since — an agent still accepts the unblock.
  if (key.startsWith('agent:')) return agentTarget(key.slice(6), 'its server');
  return null;
}

/** Human name of a target key (Blocks tab, audit text). */
function label(key) {
  if (key === 'app') return 'app block list';
  if (key === 'ufw') return 'UFW';
  if (key.startsWith('agent:')) return `agent ${key.slice(6, 14)}…`;
  if (key.startsWith('cf:')) return 'Cloudflare list';
  return key;
}

/**
 * A target that just appeared (a site switched its firewall on): give it the
 * network blocks already in force. In the background; failures are logged.
 */
async function sync(key) {
  const t = await targetByKey(key);
  if (!t) return { pushed: 0 };
  const store = require('./store');
  const now = new Date();
  const active = await store
    .actions()
    .find({ kind: 'block', active: true, targets: 'ufw', $or: [{ expiresAt: null }, { expiresAt: { $gt: now } }] })
    .limit(500)
    .toArray();
  let pushed = 0;
  for (const a of active) {
    if (a.okTargets?.includes(key)) continue;
    const hours = a.expiresAt ? Math.max(1 / 60, (new Date(a.expiresAt) - now) / 3_600_000) : 0;
    const r = await t.block(a.ip, hours, a.reason);
    if (r.ok) {
      pushed += 1;
      await store.actions().updateOne({ _id: a._id }, { $addToSet: { okTargets: key } });
    } else log.warn(`sync of ${a.ip} to ${t.label} failed: ${r.error}`);
  }
  return { pushed };
}

module.exports = { MODES, networkTargets, targetByKey, label, sync };
