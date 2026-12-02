/**
 * =============================================================================
 * soc/queries.js — What the SOC tabs read (dashboard, events, one IP)
 * =============================================================================
 *   overview()      Dashboard: events per hour by source + website requests
 *                   (24 h), open alerts by severity, open incidents, top
 *                   attacking addresses, rules that fired most (7 days),
 *                   active blocks, MTTA / MTTR (30 days), collector status
 *   events(q)       Events tab: filter by source / type / IP / user /
 *                   severity / text / time, newest first, paged by "before"
 *   ip(ip)          one address: everything the SOC knows about it
 * =============================================================================
 */

const { ObjectId } = require('mongodb');
const store = require('./store');
const ipSafety = require('./ipSafety');
const { SEVERITIES } = require('./normalize');

const HOUR = 60 * 60 * 1000;
const DAY = 24 * HOUR;
const SUCCESS_TYPES = ['ssh.auth.accepted', 'app.auth.login.success', 'console.login.success'];
const escapeRe = (s) => String(s).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

async function overview({ collector = {}, checks = {}, engineSeen = {} } = {}) {
  const now = Date.now();
  const since24 = new Date(now - DAY);
  const hourStart = new Date(Math.floor((now - DAY) / HOUR) * HOUR);

  const [perHour, requests, openAlerts, alerts24, openIncidents, topIps, topRules, blocksActive, appBlocked, resolved] = await Promise.all([
    store
      .events()
      .aggregate([{ $match: { t: { $gte: hourStart } } }, { $group: { _id: { h: { $dateTrunc: { date: '$t', unit: 'hour' } }, s: '$source' }, n: { $sum: { $ifNull: ['$fields.count', 1] } } } }])
      .toArray(),
    store
      .counters()
      .find({ kind: 'nginx', at: { $gte: hourStart } })
      .toArray(),
    store
      .alerts()
      .aggregate([{ $match: { status: { $ne: 'closed' } } }, { $group: { _id: '$severity', n: { $sum: 1 } } }])
      .toArray(),
    store.alerts().countDocuments({ createdAt: { $gte: since24 } }),
    store
      .incidents()
      .aggregate([{ $match: { status: { $in: ['new', 'investigating'] } } }, { $group: { _id: '$status', n: { $sum: 1 } } }])
      .toArray(),
    store
      .events()
      .aggregate([
        { $match: { t: { $gte: since24 }, srcip: { $exists: true }, severity: { $in: ['low', 'medium', 'high', 'critical'] }, type: { $nin: SUCCESS_TYPES } } },
        { $group: { _id: '$srcip', n: { $sum: { $ifNull: ['$fields.count', 1] } }, types: { $addToSet: '$type' }, sources: { $addToSet: '$source' }, last: { $max: '$t' } } },
        { $sort: { n: -1 } },
        { $limit: 30 },
      ])
      .toArray()
      // Our own private / loopback addresses (Nginx, local tests) aren't attackers.
      .then((rows) => rows.filter((x) => !ipSafety.isPrivate(x._id)).slice(0, 15)),
    store
      .alerts()
      .aggregate([{ $match: { lastSeen: { $gte: new Date(now - 7 * DAY) } } }, { $group: { _id: '$rule', title: { $first: '$title' }, alerts: { $sum: 1 }, hits: { $sum: '$count' } } }, { $sort: { hits: -1 } }, { $limit: 10 }])
      .toArray(),
    store.actions().countDocuments({ kind: 'block', active: true }),
    store
      .getClientDb()
      .collection('blockedips')
      .countDocuments({ $or: [{ expiresAt: { $exists: false } }, { expiresAt: null }, { expiresAt: { $gt: new Date() } }] }),
    store
      .incidents()
      .find({ resolvedAt: { $gte: new Date(now - 30 * DAY) } }, { projection: { createdAt: 1, ackAt: 1, resolvedAt: 1 } })
      .toArray(),
  ]);

  // Hour buckets (24) × sources.
  const hours = [];
  for (let h = hourStart.getTime(); h <= now; h += HOUR) hours.push({ t: h });
  const at = new Map(hours.map((x) => [x.t, x]));
  const sources = new Set();
  for (const r of perHour) {
    const row = at.get(new Date(r._id.h).getTime());
    if (!row) continue;
    row[r._id.s] = r.n;
    sources.add(r._id.s);
  }
  for (const c of requests) {
    const row = at.get(new Date(c.at).getTime());
    if (row) Object.assign(row, { requests: c.total || 0, errors4xx: c.s4 || 0, errors5xx: c.s5 || 0 });
  }

  // Which of the top IPs are blocked now.
  const ips = topIps.map((x) => x._id);
  const [blockedApp, blockedSoc] = await Promise.all([
    store.getClientDb().collection('blockedips').find({ ip: { $in: ips } }, { projection: { ip: 1 } }).toArray(),
    store.actions().find({ ip: { $in: ips }, kind: 'block', active: true }, { projection: { ip: 1, okTargets: 1 } }).toArray(),
  ]);
  const blockedSet = new Set([...blockedApp.map((b) => b.ip), ...blockedSoc.map((b) => b.ip)]);

  const avg = (xs) => (xs.length ? Math.round(xs.reduce((a, b) => a + b, 0) / xs.length) : null);
  const bySev = Object.fromEntries(SEVERITIES.map((s) => [s, 0]));
  for (const a of openAlerts) bySev[a._id] = a.n;
  const incByStatus = { new: 0, investigating: 0 };
  for (const i of openIncidents) incByStatus[i._id] = i.n;

  return {
    now,
    hours,
    sources: [...sources].sort(),
    alerts: { open: bySev, openTotal: Object.values(bySev).reduce((a, b) => a + b, 0), last24h: alerts24 },
    incidents: incByStatus,
    topIps: topIps.map((x) => ({ ip: x._id, events: x.n, types: x.types.slice(0, 8), sources: x.sources, last: x.last, blocked: blockedSet.has(x._id), trusted: ipSafety.isTrusted(x._id), cloudflare: ipSafety.isCloudflare(x._id) })),
    topRules: topRules.map((r) => ({ rule: r._id, title: r.title, alerts: r.alerts, hits: r.hits })),
    blocks: { soc: blocksActive, app: appBlocked },
    mtta: avg(resolved.filter((i) => i.ackAt).map((i) => new Date(i.ackAt) - new Date(i.createdAt))),
    mttr: avg(resolved.map((i) => new Date(i.resolvedAt) - new Date(i.createdAt))),
    resolved30d: resolved.length,
    collector,
    checks,
    seen: engineSeen,
  };
}

/** Events tab. All filters optional. */
async function events({ source, type, ip, user, severity, q, from, to, before, limit, site } = {}) {
  const f = {};
  if (site) f['fields.siteId'] = String(site);
  if (source) f.source = String(source);
  if (type) f.type = { $regex: `^${escapeRe(type)}` };
  if (ip) f.srcip = String(ip);
  if (user) f.user = String(user);
  if (severity && SEVERITIES.includes(severity)) f.severity = { $in: SEVERITIES.slice(SEVERITIES.indexOf(severity)) };
  if (q) f.$or = [{ message: { $regex: escapeRe(q), $options: 'i' } }, { 'fields.url': { $regex: escapeRe(q), $options: 'i' } }, { user: { $regex: escapeRe(q), $options: 'i' } }, { srcip: String(q) }];
  const t = {};
  if (from) t.$gte = new Date(Number(from) || from);
  if (to) t.$lte = new Date(Number(to) || to);
  if (Object.keys(t).length) f.t = t;
  // Paging: "before" = the last event's _id seen (ObjectIds sort by insert time,
  // close enough to t; the list is sorted by t then _id).
  if (before) {
    try {
      const b = await store.events().findOne({ _id: new ObjectId(String(before)) }, { projection: { t: 1 } });
      if (b) f.$and = [{ $or: [{ t: { $lt: b.t } }, { t: b.t, _id: { $lt: b._id } }] }];
    } catch {
      /* bad cursor → first page */
    }
  }
  const n = Math.max(1, Math.min(Number(limit) || 200, 1000));
  const list = await store.events().find(f).sort({ t: -1, _id: -1 }).limit(n + 1).toArray();
  return { events: list.slice(0, n), more: list.length > n };
}

/** Everything about one address. */
async function ip(raw) {
  const p = ipSafety.parse(raw);
  if (!p) throw Object.assign(new Error("That isn't an IP address."), { status: 400 });
  const a = p.text;
  const [recent, byType, first, alerts, incidents, actions, app, signIns, byApp] = await Promise.all([
    store.events().find({ srcip: a }).sort({ t: -1 }).limit(200).toArray(),
    store
      .events()
      .aggregate([{ $match: { srcip: a } }, { $group: { _id: '$type', n: { $sum: { $ifNull: ['$fields.count', 1] } }, last: { $max: '$t' } } }, { $sort: { n: -1 } }])
      .toArray(),
    store.events().find({ srcip: a }).sort({ t: 1 }).limit(1).toArray(),
    store.alerts().find({ 'entity.value': a }).sort({ lastSeen: -1 }).limit(100).toArray(),
    store.incidents().find({ 'entity.value': a }, { projection: { timeline: 0 } }).sort({ updatedAt: -1 }).limit(50).toArray(),
    store.actions().find({ ip: a }).sort({ t: -1 }).limit(50).toArray(),
    store.getClientDb().collection('blockedips').findOne({ ip: a }),
    store.events().find({ srcip: a, type: { $in: SUCCESS_TYPES } }).sort({ t: -1 }).limit(50).toArray(),
    // Which app(s) it went after: App / Behemoth / Server (normalize.js `app`)
    store
      .events()
      .aggregate([{ $match: { srcip: a, app: { $exists: true } } }, { $group: { _id: '$app', n: { $sum: { $ifNull: ['$fields.count', 1] } }, last: { $max: '$t' } } }, { $sort: { n: -1 } }])
      .toArray(),
  ]);
  return {
    ip: a,
    firstSeen: first[0]?.t || null,
    lastSeen: recent[0]?.t || null,
    byType: byType.map((x) => ({ type: x._id, n: x.n, last: x.last })),
    byApp: byApp.map((x) => ({ app: x._id, n: x.n, last: x.last })),
    events: recent,
    alerts,
    incidents,
    actions,
    signIns,
    appBlock: app ? { reason: app.reason, by: app.auto ? 'auto' : app.createdBy, since: app.createdAt, expiresAt: app.expiresAt || null, hits: app.hits || 0 } : null,
    socBlock: actions.find((x) => x.kind === 'block' && x.active) || null,
    trusted: ipSafety.isTrusted(a),
    cloudflare: ipSafety.isCloudflare(a),
    private: ipSafety.isPrivate(a),
  };
}

// -----------------------------------------------------------------------------
// Honeypot tab — attacker intel from the decoy hits an app reports
// (app.http.honeypot_* events — the Behemoth agent package will serve the
// decoys). Everything the honeypot serves is fake; this just summarises
// WHO poked it, from WHERE, and WHAT bait they went for.
// -----------------------------------------------------------------------------
const HONEYPOT_HIT = 'app.http.honeypot_hit';
const HONEYPOT_CANARY = 'app.http.honeypot_canary';

async function honeypot({ days = 7 } = {}) {
  const now = Date.now();
  const since = new Date(now - days * DAY);
  const since24 = new Date(now - DAY);

  const [perHour, topIpsRaw, topDecoys, canaries, totals, hits24] = await Promise.all([
    // Hits per hour over the window (the little timeline).
    store
      .events()
      .aggregate([
        { $match: { type: HONEYPOT_HIT, t: { $gte: since } } },
        { $group: { _id: { $dateTrunc: { date: '$t', unit: 'hour' } }, n: { $sum: 1 } } },
        { $sort: { _id: 1 } },
      ])
      .toArray(),
    // Top attacker addresses by decoy hits (drop our own private/loopback IPs).
    store
      .events()
      .aggregate([
        { $match: { type: HONEYPOT_HIT, t: { $gte: since }, srcip: { $exists: true } } },
        {
          $group: {
            _id: '$srcip',
            hits: { $sum: 1 },
            decoys: { $addToSet: '$fields.details.decoy' },
            agents: { $addToSet: '$fields.user_agent' },
            first: { $min: '$t' },
            last: { $max: '$t' },
          },
        },
        { $sort: { hits: -1 } },
        { $limit: 25 },
      ])
      .toArray()
      .then((rows) => rows.filter((x) => !ipSafety.isPrivate(x._id)).slice(0, 15)),
    // Which decoys the attackers go for most.
    store
      .events()
      .aggregate([
        { $match: { type: HONEYPOT_HIT, t: { $gte: since } } },
        { $group: { _id: { $ifNull: ['$fields.details.decoy', '$fields.url'] }, n: { $sum: 1 }, ips: { $addToSet: '$srcip' } } },
        { $sort: { n: -1 } },
        { $limit: 15 },
      ])
      .toArray(),
    // Recent canary triggers (the bait was actually used against us).
    store.events().find({ type: HONEYPOT_CANARY, t: { $gte: since } }).sort({ t: -1 }).limit(50).toArray(),
    // Totals by type over the window.
    store
      .events()
      .aggregate([
        { $match: { type: { $in: [HONEYPOT_HIT, HONEYPOT_CANARY] }, t: { $gte: since } } },
        { $group: { _id: '$type', n: { $sum: 1 }, ips: { $addToSet: '$srcip' } } },
      ])
      .toArray(),
    store.events().countDocuments({ type: HONEYPOT_HIT, t: { $gte: since24 } }),
  ]);

  // Which of the top IPs are blocked now (app block list or a SOC block).
  const ips = topIpsRaw.map((x) => x._id);
  const [blockedApp, blockedSoc] = await Promise.all([
    store.getClientDb().collection('blockedips').find({ ip: { $in: ips } }, { projection: { ip: 1 } }).toArray(),
    store.actions().find({ ip: { $in: ips }, kind: 'block', active: true }, { projection: { ip: 1 } }).toArray(),
  ]);
  const blockedSet = new Set([...blockedApp.map((b) => b.ip), ...blockedSoc.map((b) => b.ip)]);

  // The chart needs a DENSE, zero-filled timeline with NUMERIC timestamps
  // (LineChart does arithmetic on t — a Date / ISO string becomes NaN and
  // nothing draws; and hours without hits must be 0, not missing).
  // 1-hour buckets for a week, 6-hour buckets for longer windows.
  const bucketMs = days <= 7 ? 3_600_000 : 6 * 3_600_000;
  const start = Math.floor((now - days * DAY) / bucketMs) * bucketMs;
  const timeline = Array.from({ length: Math.floor((now - start) / bucketMs) + 1 }, (_, i) => ({ t: start + i * bucketMs, hits: 0 }));
  for (const row of perHour) {
    const i = Math.floor((new Date(row._id).getTime() - start) / bucketMs);
    if (i >= 0 && i < timeline.length) timeline[i].hits += row.n;
  }

  // Each canary trigger → the hit that handed that token out (one query): so
  // the tab can show the exact file the attacker read before using the bait.
  const tokens = [...new Set(canaries.map((c) => c.fields?.details?.canary).filter(Boolean))];
  const origins = tokens.length
    ? await store.events().find({ type: HONEYPOT_HIT, 'fields.details.canary': { $in: tokens } }, { projection: { t: 1, srcip: 1, 'fields.details': 1, 'fields.url': 1 } }).toArray()
    : [];
  const originOf = new Map(origins.map((o) => [o.fields.details.canary, o]));

  const byType = Object.fromEntries(totals.map((t) => [t._id, t]));
  const hitTotals = byType[HONEYPOT_HIT] || { n: 0, ips: [] };
  const canaryTotals = byType[HONEYPOT_CANARY] || { n: 0, ips: [] };

  // How many times each address actually replayed a planted credential (from
  // the real canary-trigger events — NOT every hit, which all carry a token).
  const canaryByIp = {};
  for (const c of canaries) if (c.srcip) canaryByIp[c.srcip] = (canaryByIp[c.srcip] || 0) + 1;

  return {
    now,
    days,
    totals: {
      hits: hitTotals.n,
      hits24h: hits24,
      uniqueIps: new Set((hitTotals.ips || []).filter((x) => x && !ipSafety.isPrivate(x))).size,
      canaries: canaryTotals.n,
    },
    perHour: timeline, // [{ t: ms, hits }]
    bucketHours: bucketMs / 3_600_000,
    topIps: topIpsRaw.map((x) => ({
      ip: x._id,
      hits: x.hits,
      decoys: (x.decoys || []).filter(Boolean).slice(0, 10),
      agent: (x.agents || []).filter(Boolean)[0],
      canaries: canaryByIp[x._id] || 0,
      first: x.first,
      last: x.last,
      blocked: blockedSet.has(x._id),
      trusted: ipSafety.isTrusted(x._id),
      cloudflare: ipSafety.isCloudflare(x._id),
    })),
    topDecoys: topDecoys.map((d) => ({ decoy: d._id, hits: d.n, ips: (d.ips || []).filter(Boolean).length })),
    canaries: canaries.map((c) => ({
      id: String(c._id),
      t: c.t,
      srcip: c.srcip,
      message: c.message,
      fromDecoy: c.fields?.details?.fromDecoy,
      fromPath: c.fields?.details?.fromPath,
      // The original hit (if the SOC still has it): the exact file served.
      origin: (() => {
        const o = originOf.get(c.fields?.details?.canary);
        return o ? { t: o.t, srcip: o.srcip, url: o.fields?.url, served: o.fields.details.served || null, contentType: o.fields.details.contentType, bytes: o.fields.details.bytes } : null;
      })(),
      canary: c.fields?.details?.canary,
      proto: c.fields?.details?.proto,
      host: c.fields?.details?.host,
      firstServedToIp: c.fields?.details?.firstServedToIp,
      firstServedAt: c.fields?.details?.firstServedAt,
      method: c.fields?.method,
      userAgent: c.fields?.user_agent,
      url: c.fields?.url,
    })),
  };
}

module.exports = { overview, events, ip, honeypot };
