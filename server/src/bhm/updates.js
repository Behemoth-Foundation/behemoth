/**
 * =============================================================================
 * bhm/updates.js — Newer versions of custom apps (Phase 19, the Updates app)
 * =============================================================================
 * A package may say where its updates are published — bhm.json:
 *   "updates": "https://example.com/weather/latest.json"
 * which answers  { "version": "1.3.0", "url": "https://…/weather-1.3.0.bhm",
 *                  "sha256": "<hex of the .bhm>", "notes"?: "…" }
 *
 *   check({ refresh })  every installed app with an "updates" address: is a
 *                       newer version published? (cached 6 h)
 *   fetchUpdate(id)     download it (≤ 10 MB, the SHA-256 must match) and
 *                       run the NORMAL install check (bhm/index.js inspect):
 *                       the SAME developer key, no downgrade — then the admin
 *                       sees the usual preview and approves it like any install.
 * Nothing is installed by itself.
 *
 * SAFETY (Behemoth fetching an address a package named): https only, at
 * most 3 redirects (each checked again), the host must not resolve to a
 * private / loopback / link-local address (soc/ipSafety.js isPrivate — so a
 * package can't point Behemoth at your internal network), short timeouts,
 * size limits.
 * =============================================================================
 */

const dns = require('node:dns').promises;
const crypto = require('node:crypto');
const db = require('../config/db');
const log = require('../utils/logger')('bhm');

const httpError = (status, message, code) => Object.assign(new Error(message), { status, code });
const apps = () => db.getClient().db().collection('customApps');
let cache = null; // { at, rows }
const CACHE_MS = 6 * 3600_000;

/** https only, and the host must be on the internet (not this server / the LAN). */
async function safeUrl(u) {
  let url;
  try {
    url = new URL(String(u));
  } catch {
    throw httpError(400, 'Not an address.');
  }
  if (url.protocol !== 'https:' || url.username || url.password) throw httpError(400, 'Updates come from an https:// address only.');
  // Tests (and only tests) may allow a local https server.
  if (process.env.BHM_UPDATES_ALLOW_PRIVATE === '1' && process.env.NODE_ENV !== 'production') return url;
  const ipSafety = require('../soc/ipSafety');
  const host = url.hostname.replace(/^\[|\]$/g, '');
  const addrs = ipSafety.parse(host) ? [{ address: host }] : await dns.lookup(host, { all: true }).catch(() => []);
  if (!addrs.length) throw httpError(502, `${host} doesn't resolve.`);
  if (addrs.some((a) => ipSafety.isPrivate(a.address))) throw httpError(400, `${host} is a private / internal address — updates must come from the internet.`);
  return url;
}

/** GET with the checks above, following ≤ 3 redirects (each one checked). → Buffer */
async function get(u, max) {
  let url = await safeUrl(u);
  for (let hop = 0; hop < 4; hop += 1) {
    const res = await fetch(url, { redirect: 'manual', signal: AbortSignal.timeout(max > 1e6 ? 120_000 : 15_000), headers: { 'User-Agent': 'Behemoth-Custom-App-Updates/1.0' } });
    if ([301, 302, 303, 307, 308].includes(res.status)) {
      if (hop === 3) throw httpError(502, 'Too many redirects.');
      url = await safeUrl(new URL(res.headers.get('location') || '', url));
      continue;
    }
    if (!res.ok || !res.body) throw httpError(502, `The update address answered ${res.status}.`);
    if (Number(res.headers.get('content-length')) > max) throw httpError(400, 'Too big.');
    const chunks = [];
    let n = 0;
    for await (const c of res.body) {
      n += c.length;
      if (n > max) throw httpError(400, 'Too big.');
      chunks.push(Buffer.from(c));
    }
    return Buffer.concat(chunks);
  }
  throw httpError(502, 'Too many redirects.');
}

/** The published "latest" for one app → { version, url, sha256, notes }. */
async function latestOf(a) {
  const raw = await get(a.updates, 64 * 1024);
  let j;
  try {
    j = JSON.parse(raw.toString('utf8'));
  } catch {
    throw httpError(502, 'The update address did not answer JSON.');
  }
  const version = String(j.version || '');
  if (!/^\d{1,4}\.\d{1,4}\.\d{1,6}(-[0-9A-Za-z.]{1,40})?$/.test(version)) throw httpError(502, 'The published version looks wrong.');
  if (!/^[0-9a-f]{64}$/.test(String(j.sha256 || ''))) throw httpError(502, 'The published sha256 looks wrong.');
  return { version, url: String(j.url || ''), sha256: j.sha256, notes: String(j.notes || '').slice(0, 2000) };
}

/** Every app that publishes updates: installed vs published. */
async function check({ refresh = false } = {}) {
  if (!refresh && cache && Date.now() - cache.at < CACHE_MS) return cache.rows;
  const { cmpVersion } = require('../services/updates');
  const rows = [];
  for (const a of await apps().find({ updates: { $type: 'string' } }).sort({ name: 1 }).toArray()) {
    const row = { id: a._id, name: a.name, version: a.version, signer: a.signer ? a.signer.keyId : null, latest: null, newer: false, notes: '' };
    try {
      const l = await latestOf(a);
      Object.assign(row, { latest: l.version, notes: l.notes, newer: cmpVersion(l.version, a.version) > 0 });
    } catch (err) {
      row.error = err.message;
    }
    rows.push(row);
  }
  cache = { at: Date.now(), rows };
  return rows;
}

/** Download the newer version and check it → the install preview (+ token). Nothing installed yet. */
async function fetchUpdate(id, by) {
  const a = await apps().findOne({ _id: String(id) });
  if (!a?.updates) throw httpError(404, "That app doesn't publish updates.");
  const l = await latestOf(a);
  const buf = await get(l.url, 10 * 1024 * 1024);
  const sum = crypto.createHash('sha256').update(buf).digest('hex');
  if (sum !== l.sha256) throw httpError(502, "The download's SHA-256 doesn't match what was published — not offered.");
  const preview = await require('./index').inspect(buf, by); // same key, no downgrade — the normal checks
  if (preview.app.version !== l.version) throw httpError(502, `The package says ${preview.app.version}, the publisher said ${l.version}.`);
  log.info(`${by}: fetched ${a._id} ${l.version} for review`);
  cache = null;
  return { ...preview, notes: l.notes };
}

const forget = () => {
  cache = null;
};

module.exports = { check, fetchUpdate, safeUrl, forget };
