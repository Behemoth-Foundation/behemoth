/**
 * =============================================================================
 * soc/store.js — The SOC's MongoDB collections (Behemoth's own database)
 * =============================================================================
 *   socEvents    every security event the collector keeps, one shape for all
 *                sources (soc/normalize.js). TTL = SOC_EVENT_RETENTION_DAYS.
 *   socAlerts    what the detection rules raised (soc/alerts.js). Closed
 *                alerts expire 180 days after they were closed.
 *   socIncidents cases people work on (soc/incidents.js). Kept for good.
 *   socActions   every block / unblock, by a person or automatic
 *                (soc/response.js). Kept 180 days.
 *   socKnown     "seen before" memory: which IPs each account signs in from,
 *                which IPs have used SSH (rules "sign-in from a new IP").
 *   socCounters  per-hour request totals for the dashboard (nginx 2xx… —
 *                too many to keep one by one). Kept 35 days.
 *   socIpIntel   AbuseIPDB answers per address (soc/abuseipdb.js): the last
 *                reputation check (cached ABUSEIPDB_CACHE_HOURS) + our reports
 *                to AbuseIPDB. A look-up 90 days old is forgotten.
 *   socVulnScans    vulnerability scan runs (soc/vuln/). Kept 180 days.
 *   socVulnFindings what the scans found (open / fixed / accepted). Fixed
 *                   ones are forgotten 90 days later (TTL on expireAt).
 *   socVulnDb       OSV.dev records by id (a cache — refetched when OSV
 *                   changes them; unused ones dropped after 30 days).
 *   socPlaybooks    response playbooks (soc/playbooks.js); every saved
 *                   version also goes to socPlaybookHistory.
 *   socState     small documents by _id: file / journal cursors, rule
 *                overrides, integrity baselines, the incident number.
 *
 * Indexes are created once at start-up (createIndex is a no-op when an
 * index already exists, so this is safe on every restart).
 * =============================================================================
 */

const db = require('../config/db');
const config = require('../config/env');
const log = require('../utils/logger')('soc');

const DAY = 24 * 60 * 60;

const col = (name) => db.getClient().db().collection(name);

const events = () => col('socEvents');
const alerts = () => col('socAlerts');
const incidents = () => col('socIncidents');
const actions = () => col('socActions');
const known = () => col('socKnown');
const counters = () => col('socCounters');
const state = () => col('socState');
const ipIntel = () => col('socIpIntel');
const vulnScans = () => col('socVulnScans');
const vulnFindings = () => col('socVulnFindings');
const vulnDb = () => col('socVulnDb');
const playbooks = () => col('socPlaybooks');

async function ensureIndexes() {
  try {
    await Promise.all([
      events().createIndex({ t: 1 }, { expireAfterSeconds: config.soc.retentionDays * DAY, name: 't_ttl' }),
      events().createIndex({ srcip: 1, t: -1 }),
      events().createIndex({ type: 1, t: -1 }),
      events().createIndex({ source: 1, t: -1 }),
      alerts().createIndex({ status: 1, lastSeen: -1 }),
      alerts().createIndex({ sites: 1, lastSeen: -1 }),
      events().createIndex({ 'fields.siteId': 1, t: -1 }, { sparse: true }),
      alerts().createIndex({ rule: 1, 'entity.value': 1, status: 1 }),
      alerts().createIndex({ expireAt: 1 }, { expireAfterSeconds: 0 }),
      incidents().createIndex({ status: 1, updatedAt: -1 }),
      incidents().createIndex({ 'entity.value': 1, status: 1 }),
      actions().createIndex({ t: 1 }, { expireAfterSeconds: 180 * DAY, name: 't_ttl' }),
      actions().createIndex({ ip: 1, active: 1 }),
      known().createIndex({ lastSeen: 1 }, { expireAfterSeconds: 90 * DAY }),
      counters().createIndex({ at: 1 }, { expireAfterSeconds: 35 * DAY }),
      // A look-up nobody has refreshed for 90 days is forgotten (documents
      // with only our reports and no look-up have no checkedAt and are kept).
      ipIntel().createIndex({ checkedAt: 1 }, { expireAfterSeconds: 90 * DAY }),
      // The app block list (soc/response.js): one row per address; timed
      // blocks vanish by themselves at expiresAt.
      getClientDb().collection('blockedips').createIndex({ ip: 1 }, { unique: true }),
      getClientDb().collection('blockedips').createIndex({ expiresAt: 1 }, { expireAfterSeconds: 0 }),
      vulnScans().createIndex({ startedAt: -1 }),
      vulnScans().createIndex({ startedAt: 1 }, { expireAfterSeconds: 180 * DAY, name: 'startedAt_ttl' }),
      vulnFindings().createIndex({ status: 1, sev: -1 }),
      vulnFindings().createIndex({ category: 1, status: 1 }),
      vulnFindings().createIndex({ expireAt: 1 }, { expireAfterSeconds: 0 }),
      vulnDb().createIndex({ fetchedAt: 1 }, { expireAfterSeconds: 30 * DAY }),
      playbooks().createIndex({ rules: 1, enabled: 1 }),
      col('socPlaybookHistory').createIndex({ playbookId: 1, version: -1 }),
    ]);
  } catch (err) {
    // A changed retention (TTL) needs the old index dropped first — do it once.
    if (/IndexOptionsConflict|already exists with different options|equivalent index already exists/i.test(err.message)) {
      log.info('Event retention changed — rebuilding the TTL index');
      await events().dropIndex('t_ttl').catch(() => {});
      await events().createIndex({ t: 1 }, { expireAfterSeconds: config.soc.retentionDays * DAY, name: 't_ttl' });
    } else {
      throw err;
    }
  }
}

/** Read one socState document's value (or the fallback). */
async function getState(id, fallback = null) {
  const doc = await state().findOne({ _id: id });
  return doc ? doc.value : fallback;
}

/** Write one socState document's value. */
async function setState(id, value) {
  await state().updateOne({ _id: id }, { $set: { value, updatedAt: new Date() } }, { upsert: true });
}

/** Next number in a named sequence (incident numbers: INC-1, INC-2…). */
async function nextSeq(name) {
  const r = await state().findOneAndUpdate({ _id: `seq:${name}` }, { $inc: { value: 1 } }, { upsert: true, returnDocument: 'after' });
  return r.value;
}

/** The database itself (collections outside the soc* set, e.g. blockedips). */
const getClientDb = () => db.getClient().db();

module.exports = { events, alerts, incidents, actions, known, counters, state, ipIntel, vulnScans, vulnFindings, vulnDb, playbooks, getClientDb, ensureIndexes, getState, setState, nextSeq };
