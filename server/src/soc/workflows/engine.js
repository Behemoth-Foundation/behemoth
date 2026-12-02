/**
 * =============================================================================
 * soc/workflows/engine.js — Runs the automations (Security → Automations)
 * =============================================================================
 * A workflow (socWorkflows):
 *   { name, description, enabled,
 *     trigger:   { type, config }            catalog.js TRIGGERS
 *     steps:     [{ type, params }]          catalog.js ACTIONS, in order;
 *                                            "filter" steps stop the run
 *                                            quietly when they don't match,
 *                                            and so does an action with
 *                                            nothing to do ({ skipped }:
 *                                            already blocked, private IP…)
 *                                            — later steps would only act
 *                                            on something that didn't happen
 *     onSuccess: [{ type, params }]          after every step worked
 *     onFailure: [{ type, params }]          when a step failed (the failed
 *                                            step's error is in {{error}})
 *     cooldownMinutes                        don't run again for the same
 *                                            IP / incident / alert within this
 *     maxPerHour                             runs per hour, all keys together
 *     version, createdBy/At, updatedBy/At,
 *     stats: { runs, failures, lastRunAt, lastStatus } }
 *
 * A run (socWorkflowRuns, kept 30 days):
 *   { workflowId, name, trigger, ctx (what it started with), status:
 *     success | failed | filtered | skipped | dry-run, steps: [{ i, type,
 *     label, ok, output, error, ms }], startedAt, finishedAt, by }
 *
 * Runs are queued one after another (never in parallel), so a burst of 500
 * alerts can't start 500 blocks at the same moment. Events caused BY an
 * automation (ctx.by starts with "workflow:") never start one — no loops.
 *
 * The schedule ticks every minute: everyMinutes N, or dailyAt "HH:MM"
 * (server time).
 * =============================================================================
 */

const { ObjectId } = require('mongodb');
const store = require('../store');
const bus = require('../bus');
const catalog = require('./catalog');
const log = require('../../utils/logger')('soc');

const MAX_STEPS = 25;
const MAX_QUEUE = 500;
const KEEP_RUNS_DAYS = 30;
const httpError = (status, message) => Object.assign(new Error(message), { status });

const col = () => store.getClientDb().collection('socWorkflows');
const runs = () => store.getClientDb().collection('socWorkflowRuns');

function oid(id, what = 'automation') {
  try {
    return new ObjectId(String(id));
  } catch {
    throw httpError(400, `Bad ${what} id.`);
  }
}

// -----------------------------------------------------------------------------
// Checking what the builder sent
// -----------------------------------------------------------------------------
function cleanSteps(list, where, { allowFilter = true } = {}) {
  if (!Array.isArray(list)) return [];
  if (list.length > MAX_STEPS) throw httpError(400, `At most ${MAX_STEPS} steps in ${where}.`);
  return list.map((s, i) => {
    const a = catalog.ACTIONS[s?.type];
    if (!a) throw httpError(400, `${where} step ${i + 1}: unknown action "${s?.type}".`);
    if (s.type === 'filter' && !allowFilter) throw httpError(400, `${where} can't contain filters.`);
    const params = {};
    if (s.type === 'filter') {
      const conds = Array.isArray(s.params?.conditions) ? s.params.conditions.slice(0, 20) : [];
      params.match = s.params?.match === 'any' ? 'any' : 'all';
      params.conditions = conds.map((c, k) => {
        if (!catalog.OPS[c?.op]) throw httpError(400, `${where} step ${i + 1}, condition ${k + 1}: pick a comparison.`);
        if (!/^[\w.]{1,80}$/.test(String(c.field || ''))) throw httpError(400, `${where} step ${i + 1}, condition ${k + 1}: pick a field.`);
        return { field: String(c.field), op: c.op, value: String(c.value ?? '').slice(0, 500) };
      });
      if (!params.conditions.length) throw httpError(400, `${where} step ${i + 1}: a filter needs at least one condition.`);
    } else {
      for (const f of a.params) {
        const v = s.params?.[f.key];
        if (v === undefined || v === '') continue;
        if (f.type === 'number') {
          const n = Number(v);
          if (!Number.isFinite(n) || n < (f.min ?? -Infinity) || n > (f.max ?? Infinity)) throw httpError(400, `${where} step ${i + 1}: ${f.label} out of range.`);
          params[f.key] = n;
        } else if (f.type === 'select') {
          if (!f.options.some(([val]) => val === v)) throw httpError(400, `${where} step ${i + 1}: bad choice for ${f.label}.`);
          params[f.key] = v;
        } else {
          params[f.key] = String(v).slice(0, 2000);
        }
      }
    }
    return { type: s.type, params };
  });
}

function clean(body = {}) {
  const name = String(body.name || '').trim().slice(0, 120);
  if (!name) throw httpError(400, 'Give the automation a name.');
  const t = catalog.TRIGGERS[body.trigger?.type];
  if (!t) throw httpError(400, 'Pick what starts it (the trigger).');
  const config = {};
  if (body.trigger.type === 'schedule') {
    const every = Number(body.trigger.config?.everyMinutes) || 0;
    const daily = String(body.trigger.config?.dailyAt || '').trim();
    if (every) {
      if (every < 5 || every > 10080) throw httpError(400, 'Every … minutes must be 5 to 10080.');
      config.everyMinutes = Math.round(every);
    } else if (/^([01]\d|2[0-3]):[0-5]\d$/.test(daily)) {
      config.dailyAt = daily;
    } else {
      throw httpError(400, 'A schedule needs "every … minutes" (5 or more) or a daily time like 07:30.');
    }
  }
  const steps = cleanSteps(body.steps, 'Steps');
  if (!steps.some((s) => s.type !== 'filter')) throw httpError(400, 'Add at least one action (not only filters).');
  return {
    name,
    description: String(body.description || '').trim().slice(0, 500),
    enabled: body.enabled !== false,
    trigger: { type: body.trigger.type, config },
    steps,
    onSuccess: cleanSteps(body.onSuccess, '"If it worked"', { allowFilter: false }),
    onFailure: cleanSteps(body.onFailure, '"If a step failed"', { allowFilter: false }),
    cooldownMinutes: Math.max(0, Math.min(Math.round(Number(body.cooldownMinutes) || 0), 10080)),
    maxPerHour: Math.max(1, Math.min(Math.round(Number(body.maxPerHour) || 30), 500)),
  };
}

// -----------------------------------------------------------------------------
// CRUD (routes/soc.js — admins only)
// -----------------------------------------------------------------------------
let cache = null; // enabled workflows, refreshed on every change
async function enabled() {
  if (!cache) cache = await col().find({ enabled: true }).toArray();
  return cache;
}
const invalidate = () => {
  cache = null;
};

async function list() {
  return col().find({}).sort({ name: 1 }).toArray();
}

async function get(id) {
  const w = await col().findOne({ _id: oid(id) });
  if (!w) throw httpError(404, 'Automation not found.');
  return w;
}

async function create(body, by) {
  const now = new Date();
  const doc = { ...clean(body), version: 1, createdBy: by, createdAt: now, updatedBy: by, updatedAt: now, stats: { runs: 0, failures: 0, lastRunAt: null, lastStatus: null } };
  const r = await col().insertOne(doc);
  invalidate();
  return { ...doc, _id: r.insertedId };
}

async function update(id, body, by) {
  const _id = oid(id);
  const base = Number(body.baseVersion);
  const r = await col().findOneAndUpdate({ _id, ...(Number.isFinite(base) ? { version: base } : {}) }, { $set: { ...clean(body), updatedBy: by, updatedAt: new Date() }, $inc: { version: 1 } }, { returnDocument: 'after' });
  if (!r) {
    const now = await col().findOne({ _id }, { projection: { version: 1, updatedBy: 1 } });
    if (!now) throw httpError(404, 'Automation not found.');
    throw Object.assign(httpError(409, `${now.updatedBy} saved a newer version while you were editing — reload and apply your changes again.`), { code: 'CONFLICT' });
  }
  invalidate();
  return r;
}

async function setEnabled(id, on, by) {
  const r = await col().findOneAndUpdate({ _id: oid(id) }, { $set: { enabled: Boolean(on), updatedBy: by, updatedAt: new Date() } }, { returnDocument: 'after' });
  if (!r) throw httpError(404, 'Automation not found.');
  invalidate();
  return r;
}

async function remove(id) {
  const r = await col().findOneAndDelete({ _id: oid(id) });
  if (!r) throw httpError(404, 'Automation not found.');
  invalidate();
  return r;
}

async function listRuns({ workflowId, status, limit = 100 } = {}) {
  const q = {};
  if (workflowId) q.workflowId = oid(workflowId);
  if (status && ['success', 'failed', 'filtered', 'skipped', 'dry-run'].includes(status)) q.status = status;
  return runs()
    .find(q)
    .sort({ startedAt: -1 })
    .limit(Math.max(1, Math.min(Number(limit) || 100, 500)))
    .toArray();
}

// -----------------------------------------------------------------------------
// Running
// -----------------------------------------------------------------------------
/** What a cooldown is counted per: the IP, else the incident, else the alert, else everything. */
const keyOf = (ctx) => String(ctx.ip || ctx.incidentId || ctx.alertId || '*');

/** Make ctx safe to save (ObjectIds → strings, no huge blobs). */
function snapshot(ctx) {
  try {
    return JSON.parse(JSON.stringify(ctx, (_k, v) => (typeof v === 'string' && v.length > 1000 ? `${v.slice(0, 1000)}…` : v)));
  } catch {
    return {};
  }
}

/** Run a list of steps in order. → { ok, stopped, steps, error } */
async function runSteps(list, ctx, env, offset, label) {
  const out = [];
  for (let i = 0; i < list.length; i += 1) {
    const s = list[i];
    const a = catalog.ACTIONS[s.type];
    const t0 = Date.now();
    const row = { i: offset + i, part: label, type: s.type, label: a?.label || s.type };
    try {
      const missing = (a.needs || []).filter((f) => catalog.pick(ctx, f) == null || catalog.pick(ctx, f) === '');
      if (missing.length) throw httpError(400, `Nothing to act on: ${missing.join(', ')} is empty for this event.`);
      const output = (await a.run(ctx, s.params || {}, env)) || {};
      const { _stop, ...shown } = output;
      if (a.as) ctx[a.as] = shown;
      ctx.steps = [...(ctx.steps || []), shown];
      out.push({ ...row, ok: true, output: shown, ms: Date.now() - t0 });
      if (_stop || shown.skipped) return { ok: true, stopped: true, steps: out, why: shown.skipped || 'filter did not match' };
    } catch (err) {
      out.push({ ...row, ok: false, error: String(err.message || err).slice(0, 500), ms: Date.now() - t0 });
      return { ok: false, steps: out, error: err.message };
    }
  }
  return { ok: true, steps: out };
}

/**
 * Run one workflow for one event.
 * @param {object} wf
 * @param {object} ctx - the trigger's fields
 * @param {{ dryRun?: boolean, by?: string, force?: boolean }} opts
 *   force = a person pressed "Run now" (cooldown / hourly limit don't apply)
 */
async function run(wf, ctx, { dryRun = false, by, force = false } = {}) {
  const startedAt = new Date();
  const key = keyOf(ctx);
  const base = { workflowId: wf._id || null, name: wf.name, version: wf.version, trigger: wf.trigger.type, key, ctx: snapshot(ctx), startedAt, by: by || 'SOC' };

  // Guards (not for tests / "Run now").
  if (!dryRun && !force && wf._id) {
    if (wf.cooldownMinutes && key !== '*') {
      const recent = await runs().findOne({ workflowId: wf._id, key, status: { $in: ['success', 'failed'] }, startedAt: { $gte: new Date(Date.now() - wf.cooldownMinutes * 60_000) } });
      if (recent) return finish(wf, { ...base, status: 'skipped', note: `cooldown: already ran for ${key} ${Math.round((Date.now() - recent.startedAt) / 60000)} min ago`, steps: [] }, dryRun);
    }
    const lastHour = await runs().countDocuments({ workflowId: wf._id, status: { $in: ['success', 'failed'] }, startedAt: { $gte: new Date(Date.now() - 3600_000) } });
    if (lastHour >= (wf.maxPerHour || 30)) return finish(wf, { ...base, status: 'skipped', note: `hourly limit reached (${lastHour}/${wf.maxPerHour})`, steps: [] }, dryRun);
  }

  const env = { dryRun, by: `workflow:${wf.name}`.slice(0, 80), workflow: wf };
  const work = { ...ctx };
  const main = await runSteps(wf.steps, work, env, 0, 'steps');
  let steps = main.steps;
  let status;
  if (!main.ok) {
    status = 'failed';
    work.error = main.error;
    work.failedStep = steps[steps.length - 1]?.label;
    const f = await runSteps(wf.onFailure || [], work, env, steps.length, 'onFailure');
    steps = steps.concat(f.steps);
  } else if (main.stopped) {
    status = dryRun ? 'dry-run' : 'filtered';
    base.note = `stopped at step ${steps.length}: ${main.why}`;
  } else {
    const sres = await runSteps(wf.onSuccess || [], work, env, steps.length, 'onSuccess');
    steps = steps.concat(sres.steps);
    status = dryRun ? 'dry-run' : sres.ok ? 'success' : 'failed';
  }
  return finish(wf, { ...base, status, steps, filtered: main.stopped || undefined, error: main.error }, dryRun);
}

async function finish(wf, doc, dryRun) {
  const full = { ...doc, finishedAt: new Date(), expireAt: new Date(Date.now() + KEEP_RUNS_DAYS * 86400_000) };
  if (dryRun) return full; // tests aren't saved
  const r = await runs().insertOne(full);
  if (wf._id && doc.status !== 'skipped') {
    await col().updateOne({ _id: wf._id }, { $inc: { 'stats.runs': 1, ...(doc.status === 'failed' ? { 'stats.failures': 1 } : {}) }, $set: { 'stats.lastRunAt': full.finishedAt, 'stats.lastStatus': doc.status } });
  }
  if (doc.status === 'failed') log.warn(`Automation "${wf.name}" failed: ${doc.error || 'a follow-up step failed'}`);
  return { ...full, _id: r.insertedId };
}

// -----------------------------------------------------------------------------
// Queue: one run at a time
// -----------------------------------------------------------------------------
let chain = Promise.resolve();
let queued = 0;
function enqueue(fn) {
  if (queued >= MAX_QUEUE) {
    log.warn('Automation queue full — event dropped');
    return;
  }
  queued += 1;
  chain = chain
    .then(fn)
    .catch((err) => log.warn(`Automation run failed: ${err.message}`))
    .finally(() => {
      queued -= 1;
    });
}

async function onEvent({ type, ctx }) {
  if (String(ctx.by || '').startsWith('workflow:')) return; // caused by an automation → no loops
  const list = (await enabled()).filter((w) => w.trigger.type === type);
  for (const wf of list) enqueue(() => run(wf, { trigger: type, ...ctx }));
}

// -----------------------------------------------------------------------------
// Schedule (every minute)
// -----------------------------------------------------------------------------
const lastTick = new Map(); // workflow id → last scheduled run (ms)

async function tick() {
  const now = new Date();
  for (const wf of await enabled()) {
    if (wf.trigger.type !== 'schedule') continue;
    const id = String(wf._id);
    let last = lastTick.get(id);
    if (last === undefined) {
      const r = await runs().findOne({ workflowId: wf._id, trigger: 'schedule' }, { sort: { startedAt: -1 }, projection: { startedAt: 1 } });
      last = r ? r.startedAt.getTime() : 0;
    }
    let due = false;
    if (wf.trigger.config.everyMinutes) due = now.getTime() - last >= wf.trigger.config.everyMinutes * 60_000;
    else if (wf.trigger.config.dailyAt) {
      const [h, m] = wf.trigger.config.dailyAt.split(':').map(Number);
      const today = new Date(now);
      today.setHours(h, m, 0, 0);
      due = now >= today && last < today.getTime();
    }
    if (due) {
      lastTick.set(id, now.getTime());
      enqueue(() => run(wf, { trigger: 'schedule', now }));
    } else {
      lastTick.set(id, last);
    }
  }
}

/** "Run now" / "Test": with the latest real event of the trigger's kind. */
async function sampleCtx(type, by) {
  if (type === 'alert.new' || type === 'incident.opened' || type === 'incident.status') {
    if (type === 'alert.new') {
      const a = await store.alerts().findOne({}, { sort: { createdAt: -1 } });
      if (a) return alertCtx(a);
    } else {
      const i = await store.incidents().findOne({}, { sort: { updatedAt: -1 }, projection: { timeline: 0 } });
      if (i) return { ...incidentCtx(i), ...(type === 'incident.status' ? { previous: 'new' } : {}), by };
    }
  }
  if (type === 'block.created') {
    const b = await store.actions().findOne({ kind: 'block' }, { sort: { t: -1 } });
    if (b) return { ip: b.ip, auto: Boolean(b.auto), by: b.by, rule: b.rule || null, targets: (b.okTargets || []).join(','), reason: b.reason, hours: b.hours };
  }
  if (type === 'vuln.scan.done') {
    const s = await store.vulnScans().findOne({ status: { $ne: 'running' } }, { sort: { startedAt: -1 } });
    if (s) return { status: s.status, newHigh: s.newHigh || 0, ...(s.counts || {}) };
  }
  if (type === 'schedule') return { now: new Date() };
  return { by };
}

// -----------------------------------------------------------------------------
// Event → ctx helpers (used by the code that publishes, and by sampleCtx)
// -----------------------------------------------------------------------------
function alertCtx(a) {
  const { RULE_BY_ID } = require('../rules');
  return {
    rule: a.rule,
    ruleTitle: RULE_BY_ID[a.rule]?.title || a.title,
    severity: a.severity,
    title: a.title,
    message: a.message,
    entityKind: a.entity?.kind,
    entity: a.entity?.value,
    ip: a.entity?.kind === 'ip' ? a.entity.value : undefined,
    alertId: String(a._id),
    incidentId: a.incidentId ? String(a.incidentId) : undefined,
  };
}
function incidentCtx(i) {
  return {
    number: i.number,
    title: i.title,
    severity: i.severity,
    status: i.status,
    entityKind: i.entity?.kind,
    entity: i.entity?.value,
    ip: i.entity?.kind === 'ip' ? i.entity.value : undefined,
    incidentId: String(i._id),
  };
}

let started = false;
async function start() {
  if (started) return;
  started = true;
  await Promise.all([
    col().createIndex({ enabled: 1, 'trigger.type': 1 }),
    runs().createIndex({ workflowId: 1, startedAt: -1 }),
    runs().createIndex({ workflowId: 1, key: 1, startedAt: -1 }),
    runs().createIndex({ expireAt: 1 }, { expireAfterSeconds: 0 }),
    catalog.notifications().createIndex({ t: 1 }, { expireAfterSeconds: 7 * 86400 }),
  ]);
  bus.subscribe((e) => onEvent(e).catch((err) => log.warn(`Automations: ${err.message}`)));
  setInterval(() => tick().catch((err) => log.warn(`Automation schedule: ${err.message}`)), 60_000).unref();
}

module.exports = { start, list, get, create, update, setEnabled, remove, run, listRuns, sampleCtx, clean, alertCtx, incidentCtx };
