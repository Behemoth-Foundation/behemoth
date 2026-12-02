/**
 * =============================================================================
 * agents/feed.js — The SOC's block list as a plain-text feed
 * =============================================================================
 *   GET /feed/blocklist.txt    Authorization: Bearer <a site's feed token>
 *     → one IP / range per line: every address the SOC blocks right now —
 *       app level (collection blockedips) AND network level (active blocks
 *       in socActions: SSH attackers, port scanners…), so a firewall that
 *       pulls this list ("feed" mode: Palo Alto External Dynamic List,
 *       FortiGate threat feed, pfSense / OPNsense URL table alias…) stops
 *       them all. No comments, no headers in the body — what those read.
 *
 * Each site gets its own token (Sites app → its card → App package):
 *   createToken(siteId, by) → the token, shown ONCE; only its SHA-256 is kept
 *   (site.feed = { hash, createdBy, createdAt, lastFetchAt }). A new token
 *   replaces the old one. Used by packages/agent-node blocklist().
 * =============================================================================
 */

const crypto = require('node:crypto');
const express = require('express');
const { ObjectId } = require('mongodb');
const db = require('../config/db');

const sites = () => db.getClient().db().collection('sites');
const sha256 = (x) => crypto.createHash('sha256').update(String(x)).digest('hex');
const httpError = (status, message, code) => Object.assign(new Error(message), { status, code });

async function createToken(siteId, by) {
  if (!ObjectId.isValid(String(siteId))) throw httpError(404, 'No such site.');
  const token = `bhf_${crypto.randomBytes(24).toString('base64url')}`;
  const r = await sites().findOneAndUpdate({ _id: new ObjectId(String(siteId)) }, { $set: { feed: { hash: sha256(token), createdBy: by, createdAt: new Date(), lastFetchAt: null } } }, { returnDocument: 'after' });
  if (!r) throw httpError(404, 'No such site.');
  return { name: r.name, token, auditNote: 'block-list feed token made' };
}

/** Every address the SOC blocks right now (app + network level), sorted, once each. */
async function currentList() {
  const now = new Date();
  const live = { $or: [{ expiresAt: { $exists: false } }, { expiresAt: null }, { expiresAt: { $gt: now } }] };
  const d = db.getClient().db();
  const [app, net] = await Promise.all([
    d.collection('blockedips').find(live, { projection: { ip: 1 } }).limit(50_000).toArray(),
    d.collection('socActions').distinct('ip', { kind: 'block', active: true, ...live }),
  ]);
  return [...new Set([...app.map((r) => r.ip), ...net].filter(Boolean))].sort();
}

const router = express.Router();
const tries = new Map(); // ip → [times of bad tokens]

/**
 * The token, however the client can send it:
 *   Authorization: Bearer <token>          (@behemoth/agent-node, curl)
 *   Authorization: Basic <any user>:<token>  (Palo Alto EDL, FortiGate feeds)
 *   /feed/<token>/blocklist.txt             (pfSense / OPNsense URL tables —
 *                                            they can't send headers; the
 *                                            token then sits in the URL)
 */
function tokenOf(req) {
  if (/^bhf_[\w-]{20,}$/.test(String(req.params.token || ''))) return req.params.token;
  const h = String(req.get('authorization') || '');
  const bearer = h.match(/^Bearer\s+(bhf_[\w-]{20,})$/);
  if (bearer) return bearer[1];
  const basic = h.match(/^Basic\s+([A-Za-z0-9+/=]+)$/);
  if (basic) {
    const pass = Buffer.from(basic[1], 'base64').toString('utf8').split(':').slice(1).join(':');
    if (/^bhf_[\w-]{20,}$/.test(pass)) return pass;
  }
  return null;
}

async function serve(req, res) {
  const now = Date.now();
  const bad = (tries.get(req.ip) || []).filter((t) => t > now - 15 * 60_000);
  if (bad.length >= 30) return res.status(429).type('text/plain').send('Too many wrong tokens.\n');
  const token = tokenOf(req);
  const site = token ? await sites().findOne({ 'feed.hash': sha256(token) }, { projection: { name: 1, feed: 1 } }) : null;
  if (!site) {
    tries.set(req.ip, [...bad, now]);
    return res.status(401).set('WWW-Authenticate', 'Basic realm="Behemoth block list"').type('text/plain').send('A valid feed token is needed.\n');
  }
  // Remember when it was last fetched (at most once a minute — it's polled).
  if (!site.feed.lastFetchAt || now - new Date(site.feed.lastFetchAt).getTime() > 60_000) await sites().updateOne({ _id: site._id }, { $set: { 'feed.lastFetchAt': new Date() } });
  const list = await currentList();
  return res.set('Cache-Control', 'no-store').set('X-Behemoth-Entries', String(list.length)).type('text/plain').send(list.length ? `${list.join('\n')}\n` : '');
}

router.get('/blocklist.txt', serve);
router.get('/:token/blocklist.txt', serve);

module.exports = { router, createToken, currentList };
