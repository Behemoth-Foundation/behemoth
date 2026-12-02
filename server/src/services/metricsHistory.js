/**
 * =============================================================================
 * services/metricsHistory.js — Long-term server metrics (Overview → history)
 * =============================================================================
 * The live sampler (services/systemStats.js) keeps only the last 10 minutes
 * in memory. This module keeps the LONG view: once a minute it averages that
 * minute's 5-second samples into ONE point and stores it in MongoDB
 * "systemMetrics":
 *
 *   { t: Date (start of the minute), cpu, cpuMax, mem, rx, tx, load1, disk }
 *     cpu / mem   % (average over the minute; cpuMax = the busiest 5 s)
 *     rx / tx     bytes per second, average
 *     load1       1-minute load average at the end of the minute
 *     disk        % used of the root disk "/" (or the first disk on a Mac)
 *
 * Kept METRICS_HISTORY_DAYS (default 90) by a MongoDB TTL index — MongoDB
 * deletes old points by itself. 90 days ≈ 130,000 tiny documents (~15 MB).
 *
 *   record(sample)      systemStats.js calls this for every 5-second sample
 *   history(range)      → { range, bucketSec, points: [{ t, cpu, cpuMax, mem,
 *                         rx, tx, load1, disk }] }  — averaged into at most
 *                         ~300 buckets so a chart never gets 100k points
 *
 * Ranges: 1h, 6h, 24h, 7d, 30d, 90d. A minute in which Behemoth wasn't
 * running simply has no point (the chart shows a gap, not a fake zero).
 * =============================================================================
 */

const os = require('node:os');
const db = require('../config/db');
const config = require('../config/env');
const log = require('../utils/logger')('metrics');

/** Range id → [length in seconds, bucket size in seconds] (≤ ~300 points). */
const RANGES = {
  '1h': [3600, 60], // every minute = 60 points
  '6h': [6 * 3600, 120], // 2 min = 180
  '24h': [86400, 300], // 5 min = 288
  '7d': [7 * 86400, 1800], // 30 min = 336
  '30d': [30 * 86400, 3 * 3600], // 3 h = 240
  '90d': [90 * 86400, 8 * 3600], // 8 h = 270
};

const col = () => db.getClient().db().collection('systemMetrics');

// The minute being collected: sums of its 5-second samples.
let bucket = null; // { minute, n, cpu, cpuMax, mem, rx, rxN, tx, txN }
let diskPct = null; // latest root-disk %, set by systemStats when it reads df
let ready = false;

/** Indexes (call once at start-up). */
async function init() {
  const days = config.metrics.historyDays;
  try {
    // Re-created with the new expiry if METRICS_HISTORY_DAYS changed.
    const existing = await col().indexes().catch(() => []);
    const ttl = existing.find((i) => i.name === 't_1');
    if (ttl && ttl.expireAfterSeconds !== days * 86400) await col().dropIndex('t_1');
    await col().createIndex({ t: 1 }, { expireAfterSeconds: days * 86400 });
    ready = true;
  } catch (err) {
    log.warn(`Metrics history unavailable: ${err.message}`);
  }
}

/** Store a finished minute (fire and forget — a lost point is just a gap). */
function flush(b) {
  if (!ready || !b || !b.n) return;
  const r1 = (v) => Math.round(v * 10) / 10;
  const doc = {
    t: new Date(b.minute),
    cpu: r1(b.cpu / b.n),
    cpuMax: r1(b.cpuMax),
    mem: r1(b.mem / b.n),
    rx: b.rxN ? Math.round(b.rx / b.rxN) : null,
    tx: b.txN ? Math.round(b.tx / b.txN) : null,
    load1: Math.round(os.loadavg()[0] * 100) / 100,
    disk: diskPct,
  };
  // updateOne + upsert on t: a restart inside the same minute never doubles a point.
  col()
    .updateOne({ t: doc.t }, { $set: doc }, { upsert: true })
    .catch((err) => log.warn(`Couldn't save a metrics point: ${err.message}`));
}

/** One 5-second sample { t, cpu, mem, rx, tx } from systemStats.js. */
function record(s) {
  const minute = Math.floor(s.t / 60_000) * 60_000;
  if (bucket && bucket.minute !== minute) {
    flush(bucket);
    bucket = null;
  }
  if (!bucket) bucket = { minute, n: 0, cpu: 0, cpuMax: 0, mem: 0, rx: 0, rxN: 0, tx: 0, txN: 0 };
  bucket.n += 1;
  bucket.cpu += s.cpu;
  bucket.cpuMax = Math.max(bucket.cpuMax, s.cpu);
  bucket.mem += s.mem;
  if (s.rx != null) (bucket.rx += s.rx), (bucket.rxN += 1);
  if (s.tx != null) (bucket.tx += s.tx), (bucket.txN += 1);
}

/** Latest root-disk % (systemStats.js, whenever it reads the disks). */
function setDisk(pct) {
  diskPct = pct ?? null;
}

/** Averaged history for one range (see header). */
async function history(range) {
  if (!RANGES[range]) throw Object.assign(new Error(`Range must be one of: ${Object.keys(RANGES).join(', ')}.`), { status: 400 });
  if (!ready) return { range, bucketSec: RANGES[range][1], points: [], unavailable: true };
  const [lenSec, bucketSec] = RANGES[range];
  const from = new Date(Date.now() - lenSec * 1000);
  const ms = bucketSec * 1000;
  const rows = await col()
    .aggregate([
      { $match: { t: { $gte: from } } },
      // Bucket start = t rounded down to the bucket size.
      { $group: { _id: { $subtract: [{ $toLong: '$t' }, { $mod: [{ $toLong: '$t' }, ms] }] }, cpu: { $avg: '$cpu' }, cpuMax: { $max: '$cpuMax' }, mem: { $avg: '$mem' }, rx: { $avg: '$rx' }, tx: { $avg: '$tx' }, load1: { $avg: '$load1' }, disk: { $avg: '$disk' } } },
      { $sort: { _id: 1 } },
    ])
    .toArray();
  const r1 = (v) => (v == null ? null : Math.round(v * 10) / 10);
  // A missing bucket (console was off) becomes an all-null point = a gap in the chart.
  const points = [];
  let prev = null;
  for (const r of rows) {
    const t = Number(r._id);
    if (prev != null && t - prev > ms * 1.5) points.push({ t: prev + ms, cpu: null, cpuMax: null, mem: null, rx: null, tx: null, load1: null, disk: null });
    points.push({ t, cpu: r1(r.cpu), cpuMax: r1(r.cpuMax), mem: r1(r.mem), rx: r.rx == null ? null : Math.round(r.rx), tx: r.tx == null ? null : Math.round(r.tx), load1: r.load1 == null ? null : Math.round(r.load1 * 100) / 100, disk: r1(r.disk) });
    prev = t;
  }
  return { range, bucketSec, keepDays: config.metrics.historyDays, points };
}

module.exports = { init, record, setDisk, history, RANGES };
