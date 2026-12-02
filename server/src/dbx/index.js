/**
 * =============================================================================
 * dbx/index.js — Database explorer (the Database app) — READ-ONLY
 * =============================================================================
 * Looks inside a MongoDB database — Behemoth's own (or DBX_MONGODB_URI), or
 * a SITE's: the database URI saved with the site in the Sites app (stored
 * sealed; opened here, server-side only, never sent to the browser). Every
 * call takes `site` = the site's id ('' / none = Behemoth's own). It can only READ:
 *   - the only calls made are listCollections, $collStats, find, countDocuments,
 *     listIndexes, $indexStats, explain, dbStats, serverStatus, profile -1
 *     (status) and reads of system.profile — nothing here inserts, updates,
 *     deletes or changes a setting;
 *   - best: give it its own read-only database user (DBX_MONGODB_URI, a user
 *     with the built-in "read" role, + "clusterMonitor" for index usage /
 *     server stats). Then it physically CAN'T write, whatever happens.
 *     Without DBX_MONGODB_URI it uses Behemoth's own connection.
 *     For a site: give the site a read-only user in its URI (the Sites
 *     wizard says so) — the same rule applies.
 * Site connections are kept open while used (at most MAX_SITE_CLIENTS) and
 * closed after SITE_IDLE_MS without a look; a changed URI opens a new one.
 *
 * Filters are MongoDB queries typed by an admin (JSON / Extended JSON:
 * {"status":"open"}, {"_id":{"$oid":"…"}}, {"createdAt":{"$gte":{"$date":"2026-10-01"}}}).
 * Operators that run code ($where, $function, $accumulator) are refused, and
 * every query stops after DBX_MAX_TIME_MS.
 *
 * SENSITIVE DATA is masked before it leaves the server, always:
 *   - slow queries show only the query's SHAPE (field names, operators),
 *     never the values that were searched for
 *   - any field whose NAME looks secret (password, secret, token, apiKey,
 *     hash, salt, otp, totp, twoFactor, recovery codes, private keys,
 *     cookies…) → "••• hidden"
 *   - session collections (sessions, consoleSessions…) → only _id + expiry
 * There is no "reveal" — use the Files app / mongosh on the server if a
 * real secret ever has to be read.
 *
 * Everything is admin-only and every look is in the audit log (routes/dbx.js).
 * =============================================================================
 */

const { MongoClient, ObjectId, BSON } = require('mongodb');
const config = require('../config/env');
const db = require('../config/db');
const log = require('../utils/logger')('dbx');

const { EJSON } = BSON;
const httpError = (status, message) => Object.assign(new Error(message), { status });

/**
 * A permission refusal from MongoDB? Self-hosted mongod says "not authorized" /
 * "Unauthorized"; Atlas says "user is not allowed to do action [find] on …".
 */
const denied = (err) => /not authorized|unauthorized|not allowed to do action/i.test(err?.message || '');

let own = null; // the read-only client when DBX_MONGODB_URI is set

// One client per site: siteId → { client, key (the sealed URI — changes when
// the URI does), lastUsed }.
const siteClients = new Map();
const MAX_SITE_CLIENTS = 10;
const SITE_IDLE_MS = 10 * 60_000;

async function closeClient(id) {
  const c = siteClients.get(id);
  siteClients.delete(id);
  await c?.client.close().catch(() => {});
}

// Close site connections nobody has looked at for a while.
setInterval(() => {
  for (const [id, c] of siteClients) if (Date.now() - c.lastUsed > SITE_IDLE_MS) closeClient(id);
}, 60_000).unref();

/** The selected site's database (its own URI) — or a 400/404 saying why not. */
async function siteDatabase(siteId) {
  const s = await require('../sites').internal(siteId);
  if (!s) throw httpError(404, 'No such site.');
  if (!s.databaseUri) throw httpError(400, `${s.name} has no database — add its MongoDB in the Sites app (Edit → Database).`);
  const key = s.database.uri; // the sealed text: new URI → new key
  let c = siteClients.get(s.id);
  if (c && c.key !== key) {
    await closeClient(s.id);
    c = null;
  }
  if (!c) {
    if (siteClients.size >= MAX_SITE_CLIENTS) {
      const oldest = [...siteClients.entries()].sort((a, b) => a[1].lastUsed - b[1].lastUsed)[0];
      await closeClient(oldest[0]);
    }
    const client = new MongoClient(s.databaseUri, { appName: 'behemoth-dbx', maxPoolSize: 3, readPreference: 'secondaryPreferred', serverSelectionTimeoutMS: 8000, connectTimeoutMS: 8000 });
    try {
      await client.connect();
    } catch (err) {
      await client.close().catch(() => {});
      // The driver's message can include the host — never the password (it isn't echoed).
      throw httpError(502, `Couldn't connect to ${s.name}'s database: ${String(err.message).slice(0, 160)}`);
    }
    c = { client, key, name: s.name };
    siteClients.set(s.id, c);
    log.info(`Database explorer: connected to ${s.name}'s database`);
  }
  c.lastUsed = Date.now();
  return c.client.db();
}

async function database(site) {
  if (site) return siteDatabase(String(site));
  if (config.dbx.uri) {
    if (!own) {
      own = new MongoClient(config.dbx.uri, { appName: 'behemoth-dbx', maxPoolSize: 5, readPreference: 'secondaryPreferred' });
      await own.connect();
      log.info('Database explorer: using its own connection (DBX_MONGODB_URI)');
    }
    return own.db();
  }
  return db.getClient().db();
}

// -----------------------------------------------------------------------------
// Masking
// -----------------------------------------------------------------------------
const SECRET_NAME = /pass(word|wd|phrase)?$|^pass|secret|token|api[-_]?key|apikey|hash|salt|otp|totp|two[-_]?factor|2fa|recovery[-_]?codes?|private[-_]?key|cookie|credential|signature|^key$|[-_]key$|authorization/i;
const SESSION_COLL = /session/i;
const HIDDEN = '••• hidden';

/** Deep copy with secret-looking fields replaced. */
function mask(v, depth = 0) {
  if (depth > 20) return '…';
  if (Array.isArray(v)) return v.map((x) => mask(x, depth + 1));
  if (v && typeof v === 'object' && !(v instanceof Date) && !(v instanceof ObjectId) && !Buffer.isBuffer(v) && v._bsontype === undefined) {
    const out = {};
    for (const [k, x] of Object.entries(v)) out[k] = SECRET_NAME.test(k) ? HIDDEN : mask(x, depth + 1);
    return out;
  }
  if (Buffer.isBuffer(v) || v?._bsontype === 'Binary') return `‹binary ${v.length ?? v.buffer?.length ?? '?'} bytes›`;
  return v;
}

/** One document as the browser gets it: masked, Extended JSON, size-capped. */
function present(coll, doc) {
  const safe = SESSION_COLL.test(coll) ? { _id: doc._id, expires: doc.expires ?? doc.expiresAt ?? null, note: 'session contents are never shown' } : mask(doc);
  const json = EJSON.serialize(safe, { relaxed: true });
  const text = JSON.stringify(json);
  return text.length > 200_000 ? { _id: json._id, note: `document too big to show (${Math.round(text.length / 1024)} KB)` } : json;
}

// -----------------------------------------------------------------------------
// Filters
// -----------------------------------------------------------------------------
const BANNED = new Set(['$where', '$function', '$accumulator', '$eval']);

function checkOps(v, depth = 0) {
  if (depth > 30) throw httpError(400, 'The query is nested too deeply.');
  if (Array.isArray(v)) return v.forEach((x) => checkOps(x, depth + 1));
  if (v && typeof v === 'object' && v._bsontype === undefined && !(v instanceof Date)) {
    for (const [k, x] of Object.entries(v)) {
      if (BANNED.has(k)) throw httpError(400, `${k} is not allowed here (it runs code on the database).`);
      checkOps(x, depth + 1);
    }
  }
  return undefined;
}

/** Text from the filter box → a query object (Extended JSON allowed). */
function parse(text, what) {
  const s = String(text || '').trim();
  if (!s) return {};
  if (s.length > 10_000) throw httpError(400, `The ${what} is too long.`);
  let v;
  try {
    v = EJSON.parse(s, { relaxed: false });
  } catch (err) {
    throw httpError(400, `The ${what} isn't valid JSON: ${err.message}`);
  }
  if (!v || typeof v !== 'object' || Array.isArray(v)) throw httpError(400, `The ${what} must be a JSON object, e.g. {"status": "open"}.`);
  checkOps(v);
  return v;
}

/** A collection name that exists (never system.* except system.profile, read by slowQueries). */
async function collection(name, site) {
  const n = String(name || '');
  if (!n || n.startsWith('system.')) throw httpError(400, 'Pick a collection.');
  const d = await database(site);
  const found = await d.listCollections({ name: n }, { nameOnly: true }).toArray();
  if (!found.length) throw httpError(404, `No collection called "${n}".`);
  return d.collection(n);
}

// -----------------------------------------------------------------------------
// What the app shows
// -----------------------------------------------------------------------------
/** Every collection with document count + sizes. */
async function collections(site) {
  const d = await database(site);
  const list = (await d.listCollections({}, { nameOnly: false }).toArray()).filter((c) => !c.name.startsWith('system.') && c.type !== 'view');
  const rows = await Promise.all(
    list.map(async (c) => {
      try {
        const [s] = await d
          .collection(c.name)
          .aggregate([{ $collStats: { storageStats: { scale: 1 } } }], { maxTimeMS: config.dbx.maxTimeMs })
          .toArray();
        const st = s?.storageStats || {};
        return { name: c.name, count: st.count ?? null, size: st.size ?? null, storageSize: st.storageSize ?? null, indexes: st.nindexes ?? null, indexSize: st.totalIndexSize ?? null, avgObjSize: st.avgObjSize ?? null, capped: Boolean(c.options?.capped), ttl: null, sensitive: SESSION_COLL.test(c.name) };
      } catch {
        // No collStats permission → at least the estimated count.
        const count = await d
          .collection(c.name)
          .estimatedDocumentCount()
          .catch(() => null);
        return { name: c.name, count, size: null, storageSize: null, indexes: null, indexSize: null, sensitive: SESSION_COLL.test(c.name) };
      }
    }),
  );
  return rows.sort((a, b) => a.name.localeCompare(b.name));
}

/**
 * Documents of one collection.
 * @param {{ filter?: string, sort?: string, projection?: string, skip?: number, limit?: number }} q
 */
async function find(name, q = {}, site) {
  const c = await collection(name, site);
  const filter = parse(q.filter, 'filter');
  const sort = parse(q.sort, 'sort');
  const projection = parse(q.projection, 'fields list');
  const limit = Math.max(1, Math.min(Number(q.limit) || 25, 100));
  const skip = Math.max(0, Math.min(Number(q.skip) || 0, 100_000));
  const opts = { maxTimeMS: config.dbx.maxTimeMs };
  const [docs, total] = await Promise.all([
    c
      .find(filter, { ...opts, projection: Object.keys(projection).length ? projection : undefined })
      .sort(Object.keys(sort).length ? sort : { _id: -1 })
      .skip(skip)
      .limit(limit)
      .toArray(),
    c.countDocuments(filter, { ...opts, limit: 100_000 }).catch(() => null),
  ]);
  return { collection: name, total, skip, limit, docs: docs.map((d) => present(name, d)), capped: total === 100_000 };
}

/** How MongoDB runs that filter: index used, documents read vs returned. */
async function explain(name, q = {}, site) {
  const c = await collection(name, site);
  const filter = parse(q.filter, 'filter');
  const sort = parse(q.sort, 'sort');
  const e = await c
    .find(filter, { maxTimeMS: config.dbx.maxTimeMs })
    .sort(Object.keys(sort).length ? sort : { _id: -1 })
    .limit(100)
    .explain('executionStats');
  const ex = e.executionStats || {};
  // Walk the winning plan for the stages + index names.
  const stages = [];
  const indexes = [];
  const walk = (p) => {
    if (!p) return;
    stages.push(p.stage);
    if (p.indexName) indexes.push(p.indexName);
    walk(p.inputStage);
    (p.inputStages || []).forEach(walk);
  };
  walk(e.queryPlanner?.winningPlan?.queryPlan || e.queryPlanner?.winningPlan);
  return {
    stages,
    indexes,
    collectionScan: stages.includes('COLLSCAN'),
    returned: ex.nReturned ?? null,
    keysExamined: ex.totalKeysExamined ?? null,
    docsExamined: ex.totalDocsExamined ?? null,
    ms: ex.executionTimeMillis ?? null,
  };
}

/** Indexes of one collection + how often each is used (needs clusterMonitor). */
async function indexes(name, site) {
  const c = await collection(name, site);
  const list = await c.listIndexes().toArray();
  let usage = {};
  let usageError = null;
  try {
    const st = await c.aggregate([{ $indexStats: {} }], { maxTimeMS: config.dbx.maxTimeMs }).toArray();
    usage = Object.fromEntries(st.map((s) => [s.name, { ops: Number(s.accesses?.ops ?? 0), since: s.accesses?.since || null }]));
  } catch (err) {
    usageError = denied(err) ? 'Index usage needs the "clusterMonitor" role for the explorer\'s database user.' : err.message;
  }
  let sizes = {};
  try {
    const [s] = await c.aggregate([{ $collStats: { storageStats: {} } }]).toArray();
    sizes = s?.storageStats?.indexSizes || {};
  } catch {
    /* sizes optional */
  }
  return {
    usageError,
    indexes: list.map((i) => ({
      name: i.name,
      keys: i.key,
      unique: Boolean(i.unique),
      sparse: Boolean(i.sparse),
      ttlSeconds: i.expireAfterSeconds ?? null,
      partial: i.partialFilterExpression ? EJSON.serialize(i.partialFilterExpression, { relaxed: true }) : null,
      size: sizes[i.name] ?? null,
      ops: usage[i.name]?.ops ?? null,
      since: usage[i.name]?.since ?? null,
    })),
  };
}

/** Database + server numbers (each part optional — permissions differ). */
async function overview(site) {
  const d = await database(site);
  // readOnlyUser: for Behemoth's own = DBX_MONGODB_URI is set; for a site we
  // can't know (it's whatever user its URI names) → null.
  const out = { database: d.databaseName, readOnlyUser: site ? null : Boolean(config.dbx.uri), site: site ? siteClients.get(String(site))?.name || null : null };
  try {
    const s = await d.command({ dbStats: 1, scale: 1 });
    out.db = { collections: s.collections, objects: s.objects, dataSize: s.dataSize, storageSize: s.storageSize, indexes: s.indexes, indexSize: s.indexSize };
  } catch (err) {
    out.dbError = err.message;
  }
  try {
    const st = await d.admin().command({ serverStatus: 1, repl: 0, metrics: 0, locks: 0, wiredTiger: 0 });
    out.server = { version: st.version, uptimeSec: st.uptime, connections: st.connections, opcounters: st.opcounters };
  } catch (err) {
    out.serverError = denied(err) ? 'Server numbers need the "clusterMonitor" role.' : err.message;
  }
  try {
    const p = await d.command({ profile: -1 });
    out.profiler = { level: p.was, slowms: p.slowms };
  } catch (err) {
    out.profiler = { error: denied(err) ? 'Reading the profiler setting needs "dbAdmin" (the slow-query list below still works if the profiler is on).' : err.message };
  }
  return out;
}

/**
 * A logged query → its SHAPE only: field names and operators kept, every
 * value replaced by "?". Logged queries carry real values — session ids
 * (= login tokens), phone numbers, e-mails — none of which belong on screen.
 */
function shape(v, depth = 0) {
  if (depth > 10) return '…';
  if (Array.isArray(v)) return v.slice(0, 5).map((x) => shape(x, depth + 1));
  if (v && typeof v === 'object' && v._bsontype === undefined && !(v instanceof Date)) {
    return Object.fromEntries(Object.entries(v).slice(0, 30).map(([k, x]) => [k, shape(x, depth + 1)]));
  }
  return '?';
}

/** The slowest recent operations from system.profile (when the profiler is on). */
async function slowQueries({ limit = 50 } = {}, site) {
  const d = await database(site);
  try {
    const rows = await d
      .collection('system.profile')
      .find({ ns: { $not: /\.system\./ } }, { maxTimeMS: config.dbx.maxTimeMs, projection: { op: 1, ns: 1, millis: 1, ts: 1, planSummary: 1, docsExamined: 1, keysExamined: 1, nreturned: 1, command: 1, appName: 1 } })
      .sort({ ts: -1 })
      .limit(Math.max(1, Math.min(Number(limit) || 50, 200)))
      .toArray();
    return {
      queries: rows.map((r) => ({
        ts: r.ts,
        op: r.op,
        collection: String(r.ns || '').split('.').slice(1).join('.'),
        ms: r.millis,
        plan: r.planSummary || '',
        docsExamined: r.docsExamined ?? null,
        keysExamined: r.keysExamined ?? null,
        returned: r.nreturned ?? null,
        app: r.appName || '',
        // The shape of the query only — never its values (see shape()).
        query: shape(r.command?.filter || r.command?.q || r.command?.pipeline || {}),
      })),
    };
  } catch (err) {
    // No permission is a setup fact, not a failure: say so calmly (the
    // client shows it as a note) with how to turn the list on.
    if (denied(err)) return { queries: [], unavailable: true, database: d.databaseName };
    return { queries: [], error: err.message };
  }
}

module.exports = { collections, find, explain, indexes, overview, slowQueries, mask, parse };
