/**
 * =============================================================================
 * soc/incidents.js — Cases people work on (socIncidents)
 * =============================================================================
 *   { number (INC-12), title, severity, status, assignee, entity,
 *     alertIds, createdAt, updatedAt, ackAt, resolvedAt,
 *     timeline: [{ t, kind, by, text }] }
 *
 *   status    new → investigating → resolved | false_positive
 *             (a closed one can be reopened → investigating)
 *   ackAt     the first time a person touched it (status change, assignee,
 *             note) — for MTTA (mean time to acknowledge)
 *   resolvedAt  when it was resolved / marked a false positive — for MTTR
 *   timeline  kind = 'system' (opened, alert added…) | 'alert' | 'status' |
 *             'assign' | 'note' | 'action' (block / unblock, playbook
 *             added / step ticked) — newest LAST
 *   playbooks checklists copied from playbooks (soc/playbooks.js): the ones
 *             linked to an alert's rule are added automatically
 *
 * Published for automations (soc/bus.js): incident.opened, incident.status.
 *
 * The SOC opens incidents for high / critical alerts by itself
 * (attachAlert); people can also open one from any alert.
 * =============================================================================
 */

const { ObjectId } = require('mongodb');
const store = require('./store');
const { SEVERITIES } = require('./normalize');

const STATUSES = ['new', 'investigating', 'resolved', 'false_positive'];
const OPEN = ['new', 'investigating'];
const JOIN_MS = 24 * 60 * 60 * 1000;
const MAX_TIMELINE = 500;
const rank = (s) => SEVERITIES.indexOf(s);
const httpError = (status, message) => Object.assign(new Error(message), { status });

function oid(id, what = 'incident') {
  try {
    return new ObjectId(String(id));
  } catch {
    throw httpError(400, `Bad ${what} id.`);
  }
}

const entry = (kind, by, text) => ({ t: new Date(), kind, by: by || 'SOC', text: String(text || '').slice(0, 4000) });
const pushTimeline = (...entries) => ({ timeline: { $each: entries, $slice: -MAX_TIMELINE } });

/**
 * Put an alert into an incident: the open one for the same entity updated in
 * the last 24 h, or a new one. → the incident.
 */
async function attachAlert(alert, { by = 'SOC', incidentId } = {}) {
  let inc = incidentId
    ? await store.incidents().findOne({ _id: oid(incidentId) })
    : await store.incidents().findOne({ 'entity.value': alert.entity.value, status: { $in: OPEN }, updatedAt: { $gte: new Date(Date.now() - JOIN_MS) } }, { sort: { updatedAt: -1 } });
  if (incidentId && !inc) throw httpError(404, 'Incident not found.');
  const line = `${alert.title}: ${alert.message}`;

  if (inc) {
    if (!(inc.alertIds || []).some((a) => String(a) === String(alert._id))) {
      const sev = rank(alert.severity) > rank(inc.severity) ? alert.severity : inc.severity;
      inc = await store.incidents().findOneAndUpdate(
        { _id: inc._id },
        { $addToSet: { alertIds: alert._id, apps: { $each: alert.apps || [] } }, $set: { updatedAt: new Date(), severity: sev }, $push: pushTimeline(entry('alert', by, line)) },
        { returnDocument: 'after' },
      );
    }
  } else {
    const number = await store.nextSeq('incident');
    const now = new Date();
    const doc = {
      number,
      title: `${alert.title} — ${alert.entity.value}`,
      severity: alert.severity,
      status: 'new',
      assignee: null,
      entity: alert.entity,
      apps: alert.apps || [], // which app(s) were targeted (alerts.js)
      alertIds: [alert._id],
      createdAt: now,
      updatedAt: now,
      ackAt: null,
      resolvedAt: null,
      timeline: [entry('system', by, `Opened ${by === 'SOC' ? 'automatically ' : ''}from alert "${alert.title}"`), entry('alert', by, line)],
    };
    const r = await store.incidents().insertOne(doc);
    inc = { ...doc, _id: r.insertedId };
    opened(inc, by);
  }
  await store.alerts().updateOne({ _id: alert._id }, { $set: { incidentId: inc._id } });
  await require('./playbooks').attachForAlert(inc._id, alert.rule); // lazy: playbooks → rules
  return inc;
}

/** Tell automations (lazy require: workflows → incidents). */
function opened(inc, by) {
  require('./bus').publish('incident.opened', { ...require('./workflows/engine').incidentCtx(inc), by });
}

/** A person opens an incident from one or more alerts (or none). */
async function create({ title, severity = 'medium', alertIds = [], entity }, by) {
  const ids = alertIds.map((id) => oid(id, 'alert'));
  const alerts = ids.length ? await store.alerts().find({ _id: { $in: ids } }).toArray() : [];
  const first = alerts[0];
  const number = await store.nextSeq('incident');
  const now = new Date();
  const sev = alerts.reduce((s, a) => (rank(a.severity) > rank(s) ? a.severity : s), SEVERITIES.includes(severity) ? severity : 'medium');
  const doc = {
    number,
    title: String(title || (first ? `${first.title} — ${first.entity.value}` : 'New incident')).slice(0, 200),
    severity: sev,
    status: 'investigating',
    assignee: by,
    entity: entity || first?.entity || null,
    apps: [...new Set(alerts.flatMap((a) => a.apps || []))],
    alertIds: alerts.map((a) => a._id),
    createdAt: now,
    updatedAt: now,
    ackAt: now,
    resolvedAt: null,
    timeline: [entry('system', by, `Opened by ${by}`), ...alerts.map((a) => entry('alert', by, `${a.title}: ${a.message}`))],
  };
  const r = await store.incidents().insertOne(doc);
  if (alerts.length) await store.alerts().updateMany({ _id: { $in: doc.alertIds } }, { $set: { incidentId: r.insertedId } });
  const playbooks = require('./playbooks');
  for (const rule of new Set(alerts.map((a) => a.rule))) await playbooks.attachForAlert(r.insertedId, rule);
  opened({ ...doc, _id: r.insertedId }, by);
  return { ...doc, _id: r.insertedId };
}

async function list({ status = 'open', limit = 200 } = {}) {
  const q = status === 'open' ? { status: { $in: OPEN } } : STATUSES.includes(status) ? { status } : status === 'closed' ? { status: { $nin: OPEN } } : {};
  return store
    .incidents()
    .find(q, { projection: { timeline: 0 } })
    .sort({ updatedAt: -1 })
    .limit(Math.max(1, Math.min(Number(limit) || 200, 1000)))
    .toArray();
}

async function get(id) {
  const inc = await store.incidents().findOne({ _id: oid(id) });
  if (!inc) throw httpError(404, 'Incident not found.');
  const alerts = inc.alertIds?.length ? await store.alerts().find({ _id: { $in: inc.alertIds } }).sort({ lastSeen: -1 }).toArray() : [];
  const actions = inc.entity?.kind === 'ip' ? await store.actions().find({ ip: inc.entity.value }).sort({ t: -1 }).limit(50).toArray() : [];
  return { ...inc, alerts, actions };
}

/**
 * Change status / assignee / severity / title.
 * @param {string} id
 * @param {{ status?, assignee?, severity?, title? }} patch
 * @param {string} by
 */
async function update(id, patch, by) {
  const inc = await store.incidents().findOne({ _id: oid(id) });
  if (!inc) throw httpError(404, 'Incident not found.');
  const $set = { updatedAt: new Date() };
  const lines = [];
  if (patch.status !== undefined && patch.status !== inc.status) {
    if (!STATUSES.includes(patch.status)) throw httpError(400, `Status must be one of ${STATUSES.join(', ')}.`);
    $set.status = patch.status;
    if (OPEN.includes(patch.status)) $set.resolvedAt = null;
    else $set.resolvedAt = new Date();
    lines.push(entry('status', by, `Status: ${inc.status} → ${patch.status}${patch.note ? ` — ${patch.note}` : ''}`));
    // Closing the incident closes its alerts too.
    if (!OPEN.includes(patch.status) && inc.alertIds?.length) {
      const alerts = require('./alerts');
      await alerts.setStatus(inc.alertIds.map(String), { status: 'closed', reason: `Incident INC-${inc.number} ${patch.status.replace('_', ' ')}` }, by);
    }
  }
  if (patch.assignee !== undefined && patch.assignee !== inc.assignee) {
    $set.assignee = patch.assignee ? String(patch.assignee).slice(0, 80) : null;
    lines.push(entry('assign', by, $set.assignee ? `Assigned to ${$set.assignee}` : 'Unassigned'));
  }
  if (patch.severity !== undefined && patch.severity !== inc.severity) {
    if (!SEVERITIES.includes(patch.severity)) throw httpError(400, 'Unknown severity.');
    $set.severity = patch.severity;
    lines.push(entry('status', by, `Severity: ${inc.severity} → ${patch.severity}`));
  }
  if (patch.title !== undefined && String(patch.title).trim() && patch.title !== inc.title) {
    $set.title = String(patch.title).trim().slice(0, 200);
    lines.push(entry('status', by, `Renamed to "${$set.title}"`));
  }
  if (!lines.length) return get(id);
  if (!inc.ackAt) $set.ackAt = new Date();
  await store.incidents().updateOne({ _id: inc._id }, { $set, $push: pushTimeline(...lines) });
  if ($set.status) require('./bus').publish('incident.status', { ...require('./workflows/engine').incidentCtx({ ...inc, ...$set }), previous: inc.status, by });
  return get(id);
}

async function addNote(id, text, by) {
  const t = String(text || '').trim();
  if (!t) throw httpError(400, 'Write a note first.');
  const inc = await store.incidents().findOne({ _id: oid(id) }, { projection: { ackAt: 1 } });
  if (!inc) throw httpError(404, 'Incident not found.');
  await store.incidents().updateOne({ _id: inc._id }, { $set: { updatedAt: new Date(), ...(inc.ackAt ? {} : { ackAt: new Date() }) }, $push: pushTimeline(entry('note', by, t)) });
  return get(id);
}

/** Record a block / unblock on every open incident about this IP (soc/response.js). */
async function logAction(ip, text, by) {
  await store.incidents().updateMany({ 'entity.value': ip, status: { $in: OPEN } }, { $set: { updatedAt: new Date() }, $push: pushTimeline(entry('action', by, text)) });
}

module.exports = { attachAlert, create, list, get, update, addNote, logAction, STATUSES };
