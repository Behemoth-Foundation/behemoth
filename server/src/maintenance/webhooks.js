/**
 * =============================================================================
 * maintenance/webhooks.js — Telling each site about maintenance (signed webhooks)
 * =============================================================================
 * A site that wants to know about maintenance windows gives Behemoth a
 * WEBHOOK: an https address in its own app (e.g. /hooks/behemoth, served by
 * @behemoth/agent-node's maintenanceWebhook()) plus a shared SECRET.
 *
 * STORED on the site (MongoDB sites.maintenance):
 *   { url, secret (SEALED — utils/secretBox; shown to the admin ONCE),
 *     verifiedAt (the last time the Test button got a 2xx — null = not
 *     connected), lastTest: { at, ok, status, error }, updatedBy/At }
 * Changing the address or the secret makes the site "not connected" again
 * until a new Test passes. Only CONNECTED sites can be picked for a window,
 * and with no connected site the Maintenance tab is hidden (routes/changes.js).
 *
 * SIGNING — the Standard Webhooks spec (https://www.standardwebhooks.com),
 * so any of its libraries can check our requests, not just ours:
 *   webhook-id         msg_<random>  — the SAME on every retry of one event
 *                      (the receiver uses it to ignore duplicates)
 *   webhook-timestamp  seconds since 1970 — NEW on every attempt (receivers
 *                      refuse anything more than 5 minutes off)
 *   webhook-signature  "v1,<base64 HMAC-SHA256(key, `${id}.${timestamp}.${body}`)>"
 *                      key = the bytes of the secret after "whsec_" (base64)
 * The receiver side is packages/agent-node/lib/webhook.js (verifyWebhook) —
 * keep the two in step.
 *
 * EVENTS (the body is JSON):
 *   { type: 'maintenance.scheduled' | 'maintenance.started' |
 *           'maintenance.ended' | 'maintenance.cancelled' | 'maintenance.test',
 *     timestamp: ISO time the event happened,
 *     data: { id (the window), kind, title, startsAt, endsAt, affects,
 *             notice, status: scheduled | started | ended | cancelled,
 *             site: { id, name } } }
 * Every event carries the window's WHOLE current state, so a receiver only
 * ever needs the latest one. A changed window is sent again as
 * maintenance.scheduled (or .started when it is already running).
 *
 * DELIVERY — an outbox (MongoDB maintenanceDeliveries), so a site that is
 * down for a moment still hears about it:
 *   { msgId, siteId, windowId, type, payload, status: pending | delivered |
 *     failed | superseded, attempts, nextAt, lastStatus, lastError,
 *     createdAt, deliveredAt }
 *   - tried straight away, then again after 30 s, 2 min, 10 min, 1 h, 3 h;
 *     after RETRY_DELAYS.length + 1 tries it is "failed" (shown in the
 *     Changes app next to the window)
 *   - success = an HTTP 2xx. Redirects are NOT followed (a 3xx is a failure:
 *     the signed request must reach the address the admin tested).
 *   - a newer event for the same site + window SUPERSEDES an older one still
 *     waiting — so a late "scheduled" can never arrive after "started".
 *   - each attempt "leases" the row for a minute first, so two ticks never
 *     send the same row at once.
 * The secret never leaves the server and is never logged.
 * =============================================================================
 */

const crypto = require('node:crypto');
const { ObjectId } = require('mongodb');
const db = require('../config/db');
const secretBox = require('../utils/secretBox');
const log = require('../utils/logger')('maintenance');

const sites = () => db.getClient().db().collection('sites');
const outbox = () => db.getClient().db().collection('maintenanceDeliveries');
const httpError = (status, message, code) => Object.assign(new Error(message), { status, code });

const TYPES = ['maintenance.scheduled', 'maintenance.started', 'maintenance.ended', 'maintenance.cancelled'];
/** Wait after try 1, 2, 3… before the next one (ms). */
const RETRY_DELAYS = [30_000, 120_000, 600_000, 3_600_000, 3 * 3_600_000];
const TIMEOUT_MS = 10_000;
const LEASE_MS = 60_000;

// -----------------------------------------------------------------------------
// Secrets + signatures (Standard Webhooks)
// -----------------------------------------------------------------------------

/** A fresh secret: "whsec_" + 32 random bytes in base64 (the spec allows 24–64). */
const newSecret = () => `whsec_${crypto.randomBytes(32).toString('base64')}`;

/** The webhook-signature header value for one attempt. */
function sign(secret, msgId, timestamp, body) {
  const key = Buffer.from(String(secret).replace(/^whsec_/, ''), 'base64');
  const mac = crypto.createHmac('sha256', key).update(`${msgId}.${timestamp}.${body}`).digest('base64');
  return `v1,${mac}`;
}

const newMsgId = () => `msg_${crypto.randomBytes(16).toString('hex')}`;

// -----------------------------------------------------------------------------
// Sending one request
// -----------------------------------------------------------------------------

/**
 * POST one signed event. → { ok, status, error } (never throws).
 * `body` is the exact JSON text that is signed and sent.
 */
async function post(url, secret, msgId, body) {
  const ts = Math.floor(Date.now() / 1000);
  try {
    const res = await fetch(url, {
      method: 'POST',
      redirect: 'manual',
      signal: AbortSignal.timeout(TIMEOUT_MS),
      headers: {
        'Content-Type': 'application/json',
        'User-Agent': 'Behemoth-Webhooks/1.0',
        'webhook-id': msgId,
        'webhook-timestamp': String(ts),
        'webhook-signature': sign(secret, msgId, ts, body),
      },
      body,
    });
    // We don't need the answer's body — read a little and drop it.
    await res.body?.cancel().catch(() => {});
    if (res.status >= 200 && res.status < 300) return { ok: true, status: res.status };
    const why = res.status >= 300 && res.status < 400 ? ' (a redirect — give the final address)' : '';
    return { ok: false, status: res.status, error: `HTTP ${res.status}${why}` };
  } catch (err) {
    const error = err.name === 'TimeoutError' ? `no answer within ${TIMEOUT_MS / 1000} s` : String(err.cause?.code || err.message).slice(0, 160);
    return { ok: false, status: null, error };
  }
}

// -----------------------------------------------------------------------------
// A site's webhook settings (the Sites app's Maintenance dialog)
// -----------------------------------------------------------------------------

async function siteDoc(id) {
  if (!ObjectId.isValid(String(id))) throw httpError(404, 'No such site.');
  const s = await sites().findOne({ _id: new ObjectId(String(id)) });
  if (!s) throw httpError(404, 'No such site.');
  return s;
}

/** What the browser may see of sites.maintenance — never the secret. */
function publicHook(m) {
  if (!m?.url) return null;
  return { url: m.url, secretSet: Boolean(m.secret), connected: Boolean(m.verifiedAt), verifiedAt: m.verifiedAt || null, lastTest: m.lastTest || null, updatedBy: m.updatedBy || null, updatedAt: m.updatedAt || null };
}

/** Is this site's webhook connected (a Test got a 2xx since the last change)? */
const isConnected = (s) => Boolean(s?.maintenance?.url && s.maintenance.secret && s.maintenance.verifiedAt);

function cleanHookUrl(value) {
  const s = String(value ?? '').trim();
  let u;
  try {
    u = new URL(s);
  } catch {
    throw httpError(400, 'Webhook: a full address like https://shop.example.com/hooks/behemoth.');
  }
  if (!['http:', 'https:'].includes(u.protocol)) throw httpError(400, 'Webhook: https:// (or http:// for a private address).');
  if (u.username || u.password) throw httpError(400, 'Webhook: no user name / password in the address — the signature is the proof.');
  return u.href;
}

/**
 * Set (or change) the webhook address; makes a secret the first time, or a
 * new one when `newSecret` is asked for. → { name, maintenance, secret?, notes }
 * The secret is returned ONLY here, only when it was just made.
 */
async function setHook(siteId, body, by) {
  const s = await siteDoc(siteId);
  const url = cleanHookUrl(body?.url);
  const old = s.maintenance || null;
  const makeSecret = !old?.secret || Boolean(body?.newSecret);
  const secret = makeSecret ? newSecret() : null;
  const changed = makeSecret || old?.url !== url;
  const m = {
    url,
    secret: makeSecret ? secretBox.seal(secret) : old.secret,
    // A new address or secret has to pass a Test again.
    verifiedAt: changed ? null : old.verifiedAt || null,
    lastTest: changed ? null : old.lastTest || null,
    updatedBy: by,
    updatedAt: new Date(),
  };
  await sites().updateOne({ _id: s._id }, { $set: { maintenance: m } });
  const notes = [];
  if (new URL(url).protocol === 'http:') notes.push('This address is plain http:// — the notices are signed, but anyone on the way can read them. Use https:// unless it is a private link.');
  if (changed) notes.push('Press Test: the site counts as connected once its app answers with a 2xx.');
  return { name: s.name, maintenance: publicHook(m), ...(secret ? { secret } : {}), notes, auditNote: makeSecret ? (old?.secret ? 'maintenance webhook: new secret' : 'maintenance webhook set') : 'maintenance webhook address changed' };
}

/** Forget the webhook (the site stops getting notices). */
async function removeHook(siteId) {
  const s = await siteDoc(siteId);
  await sites().updateOne({ _id: s._id }, { $set: { maintenance: null } });
  await outbox().updateMany({ siteId: String(s._id), status: 'pending' }, { $set: { status: 'failed', lastError: 'the webhook was removed' } });
  return { name: s.name, auditNote: 'maintenance webhook removed' };
}

/**
 * The Test button: one signed "maintenance.test" event, sent now (not
 * queued). A 2xx → the site is connected (verifiedAt). → { ok, status, error, maintenance }
 */
async function testHook(siteId, by) {
  const s = await siteDoc(siteId);
  const m = s.maintenance;
  if (!m?.url || !m.secret) throw httpError(400, 'Set the webhook address first.');
  const secret = secretBox.open(m.secret);
  if (!secret) throw httpError(500, "The stored secret can't be opened (was BEHEMOTH_2FA_KEY changed?) — make a new secret.");
  const body = JSON.stringify({ type: 'maintenance.test', timestamp: new Date().toISOString(), data: { site: { id: String(s._id), name: s.name }, message: 'A test from Behemoth — nothing to do.', by } });
  const r = await post(m.url, secret, newMsgId(), body);
  const now = new Date();
  const lastTest = { at: now, ok: r.ok, status: r.status, error: r.error || null };
  const set = { 'maintenance.lastTest': lastTest, ...(r.ok ? { 'maintenance.verifiedAt': now } : {}) };
  await sites().updateOne({ _id: s._id }, { $set: set });
  return { name: s.name, ...r, maintenance: publicHook({ ...m, lastTest, verifiedAt: r.ok ? now : m.verifiedAt }), auditNote: r.ok ? `maintenance webhook test OK (HTTP ${r.status})` : `maintenance webhook test FAILED: ${r.error}` };
}

/** The connected sites, for the window form: [{ id, name, domain }]. */
async function connectedSites() {
  const list = await sites()
    .find({ 'maintenance.verifiedAt': { $ne: null } }, { projection: { name: 1, domain: 1, maintenance: 1 } })
    .sort({ name: 1 })
    .toArray();
  return list.filter(isConnected).map((s) => ({ id: String(s._id), name: s.name, domain: s.domain || '' }));
}

// -----------------------------------------------------------------------------
// The outbox
// -----------------------------------------------------------------------------

/** The `data` every event carries: the window's whole current state. */
function windowData(w, status, site) {
  return {
    id: String(w._id),
    kind: w.kind,
    title: w.title,
    startsAt: new Date(w.start).toISOString(),
    endsAt: new Date(w.end).toISOString(),
    affects: w.affects || [],
    notice: w.notice || '',
    status,
    site: { id: String(site._id), name: site.name },
  };
}

/**
 * Queue one event for each of these sites (ids) and try to send it now.
 * type: one of TYPES. Sites that aren't connected (any more) are skipped.
 */
async function enqueue(w, type, siteIds) {
  if (!TYPES.includes(type)) throw new Error(`unknown webhook type ${type}`);
  const ids = [...new Set((siteIds || []).map(String))].filter((id) => ObjectId.isValid(id));
  if (!ids.length) return [];
  const list = await sites()
    .find({ _id: { $in: ids.map((id) => new ObjectId(id)) } })
    .toArray();
  const status = type.split('.')[1];
  const now = new Date();
  const queued = [];
  for (const site of list.filter(isConnected)) {
    const siteId = String(site._id);
    const windowId = String(w._id);
    // A newer event replaces one still waiting for this site + window.
    await outbox().updateMany({ siteId, windowId, status: 'pending' }, { $set: { status: 'superseded', supersededAt: now } });
    const doc = { msgId: newMsgId(), siteId, windowId, type, payload: { type, timestamp: now.toISOString(), data: windowData(w, status, site) }, status: 'pending', attempts: 0, nextAt: now, createdAt: now };
    const r = await outbox().insertOne(doc);
    queued.push(r.insertedId);
  }
  // Try them straight away (in the background — the admin's request doesn't wait).
  for (const id of queued) attempt(id).catch((err) => log.warn(`Webhook send: ${err.message}`));
  return queued;
}

/** One try at one outbox row (leased first, so it is never sent twice at once). */
async function attempt(id) {
  const now = new Date();
  const row = await outbox().findOneAndUpdate({ _id: id, status: 'pending', nextAt: { $lte: now } }, { $set: { nextAt: new Date(now.getTime() + LEASE_MS) } }, { returnDocument: 'after' });
  if (!row) return; // someone else has it, or it was superseded / done
  const site = ObjectId.isValid(row.siteId) ? await sites().findOne({ _id: new ObjectId(row.siteId) }) : null;
  if (!site?.maintenance?.url || !site.maintenance.secret) {
    await outbox().updateOne({ _id: row._id }, { $set: { status: 'failed', lastError: site ? 'the webhook was removed' : 'the site was removed' } });
    return;
  }
  const secret = secretBox.open(site.maintenance.secret);
  const r = secret ? await post(site.maintenance.url, secret, row.msgId, JSON.stringify(row.payload)) : { ok: false, status: null, error: "the stored secret can't be opened" };
  const attempts = row.attempts + 1;
  if (r.ok) {
    await outbox().updateOne({ _id: row._id }, { $set: { status: 'delivered', attempts, lastStatus: r.status, lastError: null, deliveredAt: new Date() } });
    return;
  }
  const last = attempts > RETRY_DELAYS.length;
  await outbox().updateOne({ _id: row._id }, { $set: { status: last ? 'failed' : 'pending', attempts, lastStatus: r.status, lastError: r.error, nextAt: last ? null : new Date(Date.now() + RETRY_DELAYS[attempts - 1]) } });
  // Logged without the secret or the body.
  log.warn(`Maintenance notice to ${site.name} (${row.type}) failed, try ${attempts}: ${r.error}${last ? ' — giving up' : ''}`);
}

/** Every 15 s: send what is due. */
async function tick() {
  const due = await outbox()
    .find({ status: 'pending', nextAt: { $lte: new Date() } }, { projection: { _id: 1 } })
    .limit(50)
    .toArray();
  for (const d of due) await attempt(d._id);
}

/**
 * The latest delivery per site for these windows, for the Changes app:
 * { [windowId]: [{ siteId, site, type, status, attempts, lastError, deliveredAt }] }
 */
async function deliveries(windowIds) {
  const ids = windowIds.map(String);
  if (!ids.length) return {};
  const rows = await outbox()
    .aggregate([
      { $match: { windowId: { $in: ids }, status: { $ne: 'superseded' } } },
      { $sort: { createdAt: -1 } },
      { $group: { _id: { w: '$windowId', s: '$siteId' }, last: { $first: '$$ROOT' } } },
    ])
    .toArray();
  const names = new Map(
    (
      await sites()
        .find({ _id: { $in: [...new Set(rows.map((r) => r._id.s))].filter((x) => ObjectId.isValid(x)).map((x) => new ObjectId(x)) } }, { projection: { name: 1 } })
        .toArray()
    ).map((s) => [String(s._id), s.name]),
  );
  const out = {};
  for (const { _id, last } of rows) {
    (out[_id.w] ||= []).push({ siteId: _id.s, site: names.get(_id.s) || '(removed)', type: last.type, status: last.status, attempts: last.attempts, lastError: last.lastError || null, deliveredAt: last.deliveredAt || null });
  }
  return out;
}

async function start() {
  await outbox().createIndex({ status: 1, nextAt: 1 });
  await outbox().createIndex({ windowId: 1, siteId: 1, createdAt: -1 });
  // Delivered / failed rows are kept 90 days (the Changes app shows the latest).
  await outbox().createIndex({ createdAt: 1 }, { expireAfterSeconds: 90 * 86400 });
  setInterval(() => tick().catch((err) => log.warn(`Webhook tick: ${err.message}`)), 15_000).unref();
}

module.exports = { TYPES, RETRY_DELAYS, newSecret, sign, setHook, removeHook, testHook, publicHook, isConnected, connectedSites, enqueue, deliveries, tick, start };
