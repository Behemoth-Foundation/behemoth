/**
 * =============================================================================
 * soc/engine.js — Store events, run the rules, raise alerts, auto-block
 * =============================================================================
 *   ingest(events, { backfill })
 *     1. saves the events (socEvents)
 *     2. adds each one to the in-memory tallies (per type × IP / user, last
 *        24 h) that the rules count with
 *     3. runs every enabled rule that looks at that event type
 *     4. a hit → soc/alerts.js raise() (merges repeats, opens incidents)
 *     5. the rule has autoBlock, SOC_AUTO_BLOCK is on and it isn't backfill
 *        → soc/response.js autoBlock()
 *
 * Rule settings: each rule's defaults (soc/rules.js) merged with what an
 * admin changed in the Rules tab (socState "rules": { id: { enabled,
 * params } }). Loaded at start-up, saved on change.
 *
 * The tallies live in memory only: after a restart a threshold rule starts
 * counting from zero again (worst case an attacker gets a few more tries
 * before the block — the events themselves are all saved).
 * =============================================================================
 */

const store = require('./store');
const { RULES, RULE_BY_ID } = require('./rules');
const ipSafety = require('./ipSafety');
const log = require('../utils/logger')('soc');

const DAY_MS = 24 * 60 * 60 * 1000;
const MAX_PER_KEY = 2000;

// -----------------------------------------------------------------------------
// Rule settings (defaults + admin overrides)
// -----------------------------------------------------------------------------
let overrides = {};

async function loadRules() {
  overrides = (await store.getState('rules', {})) || {};
}

/** A rule's effective settings: { enabled, params }. */
function settings(id) {
  const r = RULE_BY_ID[id];
  const o = overrides[id] || {};
  return { enabled: o.enabled !== false, params: { ...r.params, ...(o.params || {}) } };
}

/**
 * Change one rule (Rules tab). Only known numeric params are accepted, each
 * kept between 1 and 100,000.
 */
async function updateRule(id, { enabled, params } = {}) {
  const r = RULE_BY_ID[id];
  if (!r) throw Object.assign(new Error('Unknown rule.'), { status: 404 });
  const o = { ...(overrides[id] || {}) };
  if (typeof enabled === 'boolean') o.enabled = enabled;
  if (params && typeof params === 'object') {
    o.params = { ...(o.params || {}) };
    for (const [k, v] of Object.entries(params)) {
      if (!(k in r.params)) continue;
      const n = Number(v);
      if (!Number.isFinite(n) || n < 1 || n > 100_000) throw Object.assign(new Error(`${k} must be a number from 1 to 100000.`), { status: 400 });
      o.params[k] = Math.round(n);
    }
  }
  overrides = { ...overrides, [id]: o };
  await store.setState('rules', overrides);
  return settings(id);
}

/** Every rule with its settings (the alert stats are added by the route). */
function listRules() {
  return RULES.map((r) => ({
    id: r.id,
    title: r.title,
    description: r.description,
    severity: r.severity,
    mitre: r.mitre,
    types: r.types,
    autoBlock: r.autoBlock,
    defaults: r.params,
    ...settings(r.id),
  }));
}

// -----------------------------------------------------------------------------
// Tallies: `${type}|ip|${ip}` / `${type}|user|${user}` / `${type}|all|*`
//   → [{ t, w }] (time, weight), oldest first, last 24 h
// -----------------------------------------------------------------------------
const tallies = new Map();

function tally(key, t, w) {
  let list = tallies.get(key);
  if (!list) {
    list = [];
    tallies.set(key, list);
  }
  list.push({ t, w });
  while (list.length && (list.length > MAX_PER_KEY || list[0].t < t - DAY_MS)) list.shift();
}

function remember(ev) {
  const t = ev.t.getTime();
  const w = ev.type === 'ufw.blocked' || ev.type === 'fw.blocked' ? Number(ev.fields?.count) || 1 : 1;
  if (ev.srcip) tally(`${ev.type}|ip|${ev.srcip}`, t, w);
  if (ev.user) tally(`${ev.type}|user|${ev.user}`, t, w);
  tally(`${ev.type}|all|*`, t, w);
}

// Forget keys nobody has added to for a day (every 10 minutes).
setInterval(() => {
  const cutoff = Date.now() - DAY_MS;
  for (const [k, list] of tallies) if (!list.length || list[list.length - 1].t < cutoff) tallies.delete(k);
}, 10 * 60 * 1000).unref();

function count(types, by, value, sinceMs) {
  let n = 0;
  for (const type of types) {
    const list = tallies.get(`${type}|${by}|${value}`);
    if (!list) continue;
    for (let i = list.length - 1; i >= 0 && list[i].t >= sinceMs; i -= 1) n += list[i].w;
  }
  return n;
}

// "Seen before?" memory (socKnown), with a small in-process cache.
const knownCache = new Set();
async function isNew(kind, value, ev, backfill) {
  if (!value) return false;
  const id = `${kind}|${value}`;
  if (knownCache.has(id)) {
    store
      .known()
      .updateOne({ _id: id }, { $set: { lastSeen: ev.t } })
      .catch(() => {});
    return false;
  }
  const r = await store.known().findOneAndUpdate({ _id: id }, { $set: { lastSeen: ev.t, kind, value }, $setOnInsert: { firstSeen: ev.t } }, { upsert: true, returnDocument: 'before' });
  knownCache.add(id);
  if (knownCache.size > 50_000) knownCache.clear();
  // Backfill (first poll on a new server) only teaches what's normal.
  return !r && !backfill;
}

// -----------------------------------------------------------------------------
// Ingest
// -----------------------------------------------------------------------------
const byType = new Map(); // event type → rules that look at it
const byPrefix = []; // [prefix, rule] for types written 'prefix.*'
for (const r of RULES) {
  for (const t of r.types) {
    if (t.endsWith('.*')) byPrefix.push([t.slice(0, -1), r]);
    else byType.set(t, [...(byType.get(t) || []), r]);
  }
}
const rulesFor = (type) => [...(byType.get(type) || []), ...byPrefix.filter(([p]) => type.startsWith(p)).map(([, r]) => r)];

/** Stats for the dashboard: events seen since start, per source. */
const seen = {};

/**
 * @param {object[]} events - normalised events (soc/normalize.js), oldest first
 * @param {{ backfill?: boolean }} [opts]
 */
async function ingest(events, { backfill = false } = {}) {
  if (!events.length) return;
  try {
    await store.events().insertMany(events, { ordered: false });
  } catch (err) {
    log.warn(`Saving ${events.length} SOC event(s) failed: ${err.message}`);
  }
  // Lazy: alerts → incidents → response → engine would be a require cycle.
  const alerts = require('./alerts');
  const response = require('./response');

  for (const ev of events) {
    seen[ev.source] = (seen[ev.source] || 0) + 1;
    remember(ev);
    const ctx = {
      count,
      isNew: (kind, value, e) => isNew(kind, value, e, backfill),
      trusted: (ip) => ipSafety.isTrusted(ip),
    };
    for (const rule of rulesFor(ev.type)) {
      const s = settings(rule.id);
      if (!s.enabled) continue;
      let hit;
      try {
        hit = await rule.evaluate(ev, s.params, ctx);
      } catch (err) {
        log.warn(`Rule ${rule.id} failed on ${ev.type}: ${err.message}`);
        continue;
      }
      if (!hit || !hit.entity?.value) continue;
      try {
        const alert = await alerts.raise({ rule, hit, event: ev, backfill });
        if (rule.autoBlock && !backfill && hit.entity.kind === 'ip') {
          await response.autoBlock({ ip: hit.entity.value, rule, alert });
        }
      } catch (err) {
        log.warn(`Handling a ${rule.id} hit failed: ${err.message}`);
      }
    }
  }
}

module.exports = { ingest, loadRules, settings, updateRule, listRules, seen: () => seen };
