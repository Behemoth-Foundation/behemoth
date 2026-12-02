/**
 * =============================================================================
 * bhm/bridge.js — What a custom app may ask Behemoth for (Phase 19, slice 2)
 * =============================================================================
 * A custom app runs sandboxed (bhm/index.js): no cookies, no API, no network.
 * Its only way to Behemoth is the BRIDGE: its page posts a request to the
 * desktop (bhm-sdk.js → postMessage), the desktop forwards it here
 * (POST /api/bhm/:id/call, as the signed-in person), and this checks it
 * against the permissions the admin GRANTED at install — nothing else:
 *
 *   method            needs           answers / does
 *   app.info          —               its own name, version, permissions
 *   sites.list        sites:read      the sites: name, slug, domain, where, health
 *                                     (never secrets, paths, tokens or env)
 *   uptime.list       uptime:read     the monitors: name, kind, state, last check
 *   logs.tail         logs:read:<slug> the last ≤ 200 lines of THAT site's log
 *   notify.send       notify:send     one notification (event "Custom apps")
 *                                     through the Notifications rules — at
 *                                     most 10 per app per hour
 *   storage.get/set/delete/list   storage   its own key-value store (shared
 *                                     by its users): ≤ 200 keys, ≤ 64 KB a
 *                                     value, ≤ 1 MB in all
 * (openApp and theme are the desktop's own business — no server call.)
 *
 * Every call: the app must be installed, the person signed in, ≤ 120 calls a
 * minute per app and person; every call is audited (console.bhm.call — a
 * change at medium severity, a read at low).
 * =============================================================================
 */

const db = require('../config/db');
const { LOGS_RE } = require('./package');

const httpError = (status, message, code) => Object.assign(new Error(message), { status, code });
const apps = () => db.getClient().db().collection('customApps');
const storage = () => db.getClient().db().collection('customAppStorage');

const KEY_RE = /^[A-Za-z0-9._:-]{1,100}$/;
const LIMITS = { keys: 200, value: 64 * 1024, total: 1024 * 1024, callsPerMin: 120, notifyPerHour: 10 };

// In memory (one Behemoth process): calls per app+person per minute, notifications per app per hour.
const calls = new Map(); // `${app}|${user}` → [times]
const notes = new Map(); // app → [times]
function within(map, key, max, ms) {
  const now = Date.now();
  const list = (map.get(key) || []).filter((t) => now - t < ms);
  if (list.length >= max) {
    map.set(key, list);
    return false;
  }
  list.push(now);
  map.set(key, list);
  return true;
}

/** Does the app hold this permission? (logs:read:<slug> is per site.) */
const has = (app, perm) => (app.permissions || []).includes(perm);
function need(app, perm) {
  if (!has(app, perm)) throw httpError(403, `${app.name} wasn't given "${perm}" when it was installed.`, 'NOT_PERMITTED');
}

const str = (v, max, what) => {
  const s = typeof v === 'string' ? v : '';
  if (!s.trim()) throw httpError(400, `${what} is missing.`);
  return s.slice(0, max);
};

// ---- the methods ------------------------------------------------------------------------
const METHODS = {
  'app.info': { read: true, run: (app) => ({ id: app._id, name: app.name, version: app.version, permissions: app.permissions, routes: app.routes }) },

  'sites.list': {
    read: true,
    run: async (app) => {
      need(app, 'sites:read');
      const list = await require('../sites').list();
      // Only what a status widget needs — no folders, env files, processes, tokens.
      return list.map((s) => ({ id: s.id, name: s.name, slug: s.slug, domain: s.domain || '', location: s.location, health: s.lastCheck ? { ok: Boolean(s.lastCheck.ok), at: s.lastCheck.at || null } : null }));
    },
  },

  'uptime.list': {
    read: true,
    run: async (app) => {
      need(app, 'uptime:read');
      const list = await require('../uptime').list();
      return list.map((m) => ({ id: String(m._id), name: m.name, kind: m.kind || 'http', state: m.state, since: m.since || null, lastCheck: m.lastCheck ? { at: m.lastCheck.t || null, ok: Boolean(m.lastCheck.ok), ms: m.lastCheck.ms ?? null, status: m.lastCheck.status ?? null } : null }));
    },
  },

  'logs.tail': {
    read: true,
    run: async (app, p) => {
      const slug = str(p.site, 63, 'site');
      if (!LOGS_RE.test(`logs:read:${slug}`)) throw httpError(400, 'Bad site.');
      need(app, `logs:read:${slug}`);
      const site = await db.getClient().db().collection('sites').findOne({ slug }, { projection: { _id: 1, logs: 1, location: 1 } });
      if (!site) throw httpError(404, `No site "${slug}".`);
      // Its first log file on this server, else what the SOC has for it.
      const id = site.location !== 'agent' && (site.logs || []).length ? `site-${site._id}-0` : `site-${site._id}-soc`;
      const n = Math.max(1, Math.min(200, Math.round(Number(p.lines) || 50)));
      const r = await require('../services/logs').tail(id, n);
      // (the logs service has its own minimum — exactly what was asked for, the newest)
      return { site: slug, lines: (r.lines || []).slice(-n).map((l) => ({ t: l.t || null, level: l.level || 'info', text: String(l.text ?? '').slice(0, 2000) })) };
    },
  },

  'notify.send': {
    run: async (app, p) => {
      need(app, 'notify:send');
      if (!within(notes, app._id, LIMITS.notifyPerHour, 3600_000)) throw httpError(429, `${app.name} already sent ${LIMITS.notifyPerHour} notifications this hour.`, 'RATE_LIMITED');
      const severity = ['info', 'low', 'medium', 'high'].includes(p.severity) ? p.severity : 'info'; // never "critical" (that cuts through quiet hours)
      const notify = require('../notify');
      const queued = await notify.dispatch(notify.message('app', { appId: app._id, app: app.name, title: str(p.title, 120, 'title'), text: typeof p.message === 'string' ? p.message.slice(0, 1000) : '', severity }));
      return { queued };
    },
  },

  'storage.get': {
    read: true,
    run: async (app, p) => {
      need(app, 'storage');
      const key = str(p.key, 100, 'key');
      if (!KEY_RE.test(key)) throw httpError(400, 'A key is 1-100 of A-Z a-z 0-9 . _ : -');
      const d = await storage().findOne({ app: app._id, key });
      return { key, value: d ? JSON.parse(d.value) : null };
    },
  },
  'storage.list': {
    read: true,
    run: async (app) => {
      need(app, 'storage');
      return { keys: (await storage().find({ app: app._id }, { projection: { key: 1, size: 1 } }).sort({ key: 1 }).toArray()).map((d) => d.key) };
    },
  },
  'storage.set': {
    run: async (app, p) => {
      need(app, 'storage');
      const key = str(p.key, 100, 'key');
      if (!KEY_RE.test(key)) throw httpError(400, 'A key is 1-100 of A-Z a-z 0-9 . _ : -');
      if (p.value === undefined) throw httpError(400, 'value is missing (null is fine).');
      const value = JSON.stringify(p.value);
      if (Buffer.byteLength(value) > LIMITS.value) throw httpError(413, `A value is at most ${LIMITS.value / 1024} KB.`);
      const others = await storage().find({ app: app._id, key: { $ne: key } }, { projection: { size: 1 } }).toArray();
      if (others.length >= LIMITS.keys) throw httpError(413, `At most ${LIMITS.keys} keys.`);
      if (others.reduce((n, d) => n + (d.size || 0), 0) + Buffer.byteLength(value) > LIMITS.total) throw httpError(413, `At most ${LIMITS.total / 1048576} MB in all.`);
      await storage().updateOne({ app: app._id, key }, { $set: { value, size: Buffer.byteLength(value), updatedAt: new Date() } }, { upsert: true });
      return { ok: true };
    },
  },
  'storage.delete': {
    run: async (app, p) => {
      need(app, 'storage');
      const key = str(p.key, 100, 'key');
      await storage().deleteOne({ app: app._id, key });
      return { ok: true };
    },
  },
};

/**
 * One bridge call → its answer. Throws { status, message, code } — the
 * desktop hands the message back to the app.
 */
async function call(appId, method, params, user) {
  const app = await apps().findOne({ _id: String(appId) });
  if (!app) throw httpError(404, 'No such app (it was removed).', 'NO_APP');
  const m = METHODS[String(method)];
  if (!m) throw httpError(400, `Unknown bridge call "${String(method).slice(0, 40)}".`, 'UNKNOWN');
  if (!within(calls, `${app._id}|${user}`, LIMITS.callsPerMin, 60_000)) throw httpError(429, 'Too many calls — slow down.', 'RATE_LIMITED');
  const p = params && typeof params === 'object' && !Array.isArray(params) ? params : {};
  return { result: await m.run(app, p), read: Boolean(m.read), app };
}

let indexed = false;
async function ensureIndexes() {
  if (indexed) return;
  await storage().createIndex({ app: 1, key: 1 }, { unique: true });
  indexed = true;
}

module.exports = { call, ensureIndexes, METHODS, LIMITS };
