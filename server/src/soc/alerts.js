/**
 * =============================================================================
 * soc/alerts.js — What the rules raise (socAlerts)
 * =============================================================================
 * An alert = one rule firing about one entity (an IP, a user, a file…):
 *   { rule, title, severity, mitre, entity: { kind, value }, message,
 *     details, status: 'new' | 'acknowledged' | 'closed', count,
 *     firstSeen, lastSeen, eventIds (last 50), incidentId, autoBlocked,
 *     ackAt/ackBy, closedAt/closedBy/closeReason, expireAt }
 *
 * Repeats merge: while an alert for the same rule + entity is still open
 * and was last seen within the hour, a new hit only raises its count, last
 * seen time, message and (if higher) severity. Otherwise a new alert.
 *
 * High / critical alerts are put into an incident automatically
 * (soc/incidents.js): the open one for the same entity from the last 24 h,
 * or a new one.
 *
 * A NEW alert (not a merged repeat, not backfill) is published as
 * "alert.new" for automations (soc/bus.js → soc/workflows/).
 *
 * MAINTENANCE: during an active maintenance window, alerts from the rules
 * a planned outage causes (maintenance/index.js MUTED_RULES) are saved
 * already acknowledged ("muted": no incident, no toast, no automation).
 *
 * Closed alerts are deleted 180 days after closing (TTL on expireAt).
 * =============================================================================
 */

const { ObjectId } = require('mongodb');
const store = require('./store');
const { SEVERITIES } = require('./normalize');

const MERGE_MS = 60 * 60 * 1000;
const KEEP_CLOSED_MS = 180 * 24 * 60 * 60 * 1000;
const rank = (s) => SEVERITIES.indexOf(s);
const higher = (a, b) => (rank(a) >= rank(b) ? a : b);
const httpError = (status, message) => Object.assign(new Error(message), { status });

/**
 * A rule fired. → the alert document (new or merged).
 * @param {{ rule: object, hit: object, event: object, backfill?: boolean }} a
 */
async function raise({ rule, hit, event, backfill = false }) {
  const severity = hit.severity || rule.severity;
  const at = event.t || new Date();
  const existing = await store.alerts().findOne({ rule: rule.id, 'entity.value': hit.entity.value, status: { $ne: 'closed' }, lastSeen: { $gte: new Date(at.getTime() - MERGE_MS) } }, { sort: { lastSeen: -1 } });

  let alert;
  if (existing) {
    const update = {
      $set: { lastSeen: at, message: hit.message, severity: higher(existing.severity, severity), ...(hit.details ? { details: hit.details } : {}) },
      $inc: { count: 1 },
      ...(event._id ? { $push: { eventIds: { $each: [event._id], $slice: -50 } } } : {}),
      // Which app(s) / site(s) / server(s) this attacker went after.
      ...(event.app || event.fields?.siteId || event.fields?.host
        ? { $addToSet: { ...(event.app ? { apps: event.app } : {}), ...(event.fields?.siteId ? { sites: event.fields.siteId } : {}), ...(event.fields?.host ? { hosts: event.fields.host } : {}) } }
        : {}),
    };
    alert = await store.alerts().findOneAndUpdate({ _id: existing._id }, update, { returnDocument: 'after' });
    // Keep the incident's "targeted app(s)" in step with its alerts.
    if (event.app && alert.incidentId) await store.incidents().updateOne({ _id: alert.incidentId }, { $addToSet: { apps: event.app } });
  } else {
    const mw = backfill ? null : await require('../maintenance').mutes(rule.id); // lazy: maintenance → soc/bus
    const doc = {
      rule: rule.id,
      title: rule.title,
      severity,
      mitre: rule.mitre,
      entity: hit.entity,
      apps: event.app ? [event.app] : [],
      // The site (Sites app) and server (agent / log source) it came from, if known.
      sites: event.fields?.siteId ? [event.fields.siteId] : [],
      hosts: event.fields?.host ? [event.fields.host] : [],
      message: hit.message,
      details: hit.details,
      status: 'new',
      count: 1,
      firstSeen: at,
      lastSeen: at,
      createdAt: new Date(),
      eventIds: event._id ? [event._id] : [],
      incidentId: null,
      autoBlocked: false,
      backfill: backfill || undefined,
      ...(mw ? { status: 'acknowledged', ackAt: new Date(), ackBy: `maintenance window: ${mw.title}`, muted: true } : {}),
    };
    const r = await store.alerts().insertOne(doc);
    alert = { ...doc, _id: r.insertedId, isNew: true };
  }

  if ((alert.severity === 'high' || alert.severity === 'critical') && !alert.incidentId && !alert.muted) {
    const incidents = require('./incidents');
    const inc = await incidents.attachAlert(alert, { by: 'SOC' });
    alert = { ...alert, incidentId: inc._id };
  }
  if (alert.isNew && !backfill && !alert.muted) require('./bus').publish('alert.new', require('./workflows/engine').alertCtx(alert));
  delete alert.isNew;
  return alert;
}

/** List alerts for the Alerts tab. */
async function list({ status = 'open', severity, rule, ip, site, limit = 200 } = {}) {
  const q = {};
  if (status === 'open') q.status = { $ne: 'closed' };
  else if (status === 'new' || status === 'acknowledged' || status === 'closed') q.status = status;
  if (severity && rank(severity) >= 0) q.severity = { $in: SEVERITIES.filter((s) => rank(s) >= rank(severity)) };
  if (rule) q.rule = String(rule);
  if (ip) q['entity.value'] = String(ip);
  if (site) q.sites = String(site);
  return store
    .alerts()
    .find(q)
    .sort({ lastSeen: -1 })
    .limit(Math.max(1, Math.min(Number(limit) || 200, 1000)))
    .toArray();
}

/**
 * Acknowledge / close / reopen one alert (or several).
 * @param {string[]} ids
 * @param {{ status: 'acknowledged'|'closed'|'new', reason?: string }} change
 * @param {string} by - username
 */
async function setStatus(ids, { status, reason }, by) {
  if (!['acknowledged', 'closed', 'new'].includes(status)) throw httpError(400, 'Status must be acknowledged, closed or new.');
  const _ids = ids.map((id) => {
    try {
      return new ObjectId(String(id));
    } catch {
      throw httpError(400, 'Bad alert id.');
    }
  });
  const now = new Date();
  const $set = { status };
  const $unset = {};
  if (status === 'acknowledged') Object.assign($set, { ackAt: now, ackBy: by });
  if (status === 'closed') Object.assign($set, { closedAt: now, closedBy: by, closeReason: String(reason || '').slice(0, 300), expireAt: new Date(now.getTime() + KEEP_CLOSED_MS) });
  if (status === 'new') Object.assign($unset, { closedAt: '', closedBy: '', closeReason: '', expireAt: '' });
  await store.alerts().updateMany({ _id: { $in: _ids } }, { $set, ...(Object.keys($unset).length ? { $unset } : {}) });
  return store
    .alerts()
    .find({ _id: { $in: _ids } })
    .toArray();
}

async function get(id) {
  let _id;
  try {
    _id = new ObjectId(String(id));
  } catch {
    throw httpError(400, 'Bad alert id.');
  }
  const a = await store.alerts().findOne({ _id });
  if (!a) throw httpError(404, 'Alert not found.');
  const events = a.eventIds?.length
    ? await store
        .events()
        .find({ _id: { $in: a.eventIds } })
        .sort({ t: -1 })
        .limit(50)
        .toArray()
    : [];
  return { ...a, events };
}

module.exports = { raise, list, setStatus, get };
