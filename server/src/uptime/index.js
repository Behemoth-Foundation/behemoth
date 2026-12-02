/**
 * =============================================================================
 * uptime/index.js — Uptime & SSL monitor (the Uptime app)
 * =============================================================================
 * Monitors (uptimeMonitors) — admins add / edit them in the Uptime window:
 *   { name, url, method GET|HEAD, expect "200-399" (status ranges, comma
 *     list), keyword (optional text the page must contain), everySec (30-
 *     3600), timeoutMs, enabled, domain (for the expiry check — empty =
 *     the URL's last two labels, e.g. example.com; "-" = no check),
 *     createdBy/At,
 *     kind: http (default) | container — a CONTAINER monitor (Phase 18,
 *     Vessels) has container: <name>, url docker://<name>, and asks the
 *     Docker helper: running + not "unhealthy" (Docker's HEALTHCHECK),
 *     siteId (optional — the site it watches: the Uptime app filters by it,
 *     and its SOC events / alerts are tagged with it),
 *     auto (true = made by syncSites() from the site's settings) }
 *   + live state: { state: up|down|unknown, since, lastCheck: { t, ok,
 *     status, ms, error }, fails (in a row), cert: { validTo, daysLeft,
 *     issuer, checkedAt }, domainExpiry: { expiresAt, daysLeft, checkedAt } }
 *
 * Checks (uptimeChecks, kept 35 days): one per monitor per interval
 *   { monitorId, t, ok, status, ms, error }
 * Outages (uptimeOutages, kept 1 year): { monitorId, name, start, end, reason }
 * Days (uptimeDaily, kept 400 days): { monitorId, day: 'YYYY-MM-DD' (UTC),
 *   n, ok } — one counter per monitor per day, bumped by every check; the
 *   public status pages' 90-day bars (status/). Filled from the 35 days of
 *   checks the first time it's empty.
 *
 * DOWN = UPTIME_FAIL_THRESHOLD failed checks in a row (default 2 — one
 * blip isn't an outage). Going down / coming back up:
 *   - an SOC event (uptime.down / uptime.up → rule uptime.down → alert +
 *     incident; the "up" event closes nothing by itself, it's recorded)
 *   - an automation trigger (soc/bus.js: uptime.down, uptime.up)
 * Certificates are read from the HTTPS connection itself (hourly); domain
 * expiry from the public registry (RDAP, https://rdap.org — daily). Below
 * UPTIME_CERT_WARN_DAYS / UPTIME_DOMAIN_WARN_DAYS → uptime.expiring
 * (at most once a day per monitor).
 *
 * PER SITE (syncSites — at start and whenever a site is added / changed /
 * removed): every site gets a DEFAULT monitor without anyone asking —
 *   its health check URL if it has one, else https://<its domain>/ —
 *   named "<site> — health" / "<site> — website", auto: true.
 *   - the site's URL changes → the auto monitor follows it
 *   - the site is removed → its auto monitor goes too
 *   - an admin EDITS an auto monitor → it becomes theirs (auto: false) and
 *     is never touched by the sync again (it keeps its siteId)
 *   - an admin DELETES an auto monitor → that site is marked
 *     sites.uptimeAuto = false and gets no new default (until an admin
 *     ticks "default check" again — POST /api/uptime/site-defaults/:id)
 *
 * The limit of checking from the server itself: if the WHOLE server is
 * down, nothing here runs — an outside monitor is needed for that.
 * =============================================================================
 */

const https = require('node:https');
const http = require('node:http');
const { ObjectId } = require('mongodb');
const config = require('../config/env');
const db = require('../config/db');
const log = require('../utils/logger')('uptime');

const DAY = 86400_000;
const httpError = (status, message) => Object.assign(new Error(message), { status });
const col = (n) => db.getClient().db().collection(n);
const monitors = () => col('uptimeMonitors');
const checks = () => col('uptimeChecks');
const outages = () => col('uptimeOutages');
const daily = () => col('uptimeDaily');

function oid(id) {
  try {
    return new ObjectId(String(id));
  } catch {
    throw httpError(400, 'Bad monitor id.');
  }
}

// -----------------------------------------------------------------------------
// Monitors (CRUD)
// -----------------------------------------------------------------------------
/** "200-399,401" → [[200,399],[401,401]] */
function parseExpect(s) {
  const out = String(s || '200-399')
    .split(',')
    .map((p) => p.trim().match(/^(\d{3})(?:-(\d{3}))?$/))
    .filter(Boolean)
    .map((m) => [Number(m[1]), Number(m[2] || m[1])]);
  return out.length ? out : [[200, 399]];
}

/** "https://behemoth.example.com/x" → "example.com" */
function domainOf(url) {
  try {
    const h = new URL(url).hostname;
    if (/^[\d.]+$/.test(h) || h.includes(':') || h === 'localhost') return '';
    return h.split('.').slice(-2).join('.');
  } catch {
    return '';
  }
}

// A container's name (Vessels / Docker): what `docker run --name` accepts.
const CONTAINER_RE = /^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,127}$/;

function clean(b = {}) {
  const name = String(b.name || '').trim().slice(0, 80);
  if (!name) throw httpError(400, 'Give the monitor a name.');
  const everySec0 = Math.round(Number(b.everySec) || 60);
  if (everySec0 < 30 || everySec0 > 3600) throw httpError(400, 'Check every 30 to 3600 seconds.');
  // A CONTAINER monitor (Phase 18): asks the Docker helper whether the container
  // runs and — when its image has a HEALTHCHECK — whether Docker says it's healthy.
  // Its "url" is docker://<name> (shown in the list; status pages never show it).
  if (b.kind === 'container') {
    const c = String(b.container || '').trim();
    if (!CONTAINER_RE.test(c)) throw httpError(400, 'Container: its name, e.g. shop-web (letters, digits, _ . -).');
    return { kind: 'container', container: c, name, url: `docker://${c}`, method: 'GET', expect: '', keyword: '', everySec: everySec0, timeoutMs: 20_000, domain: '-', enabled: b.enabled !== false, siteId: b.siteId && ObjectId.isValid(String(b.siteId)) ? String(b.siteId) : null };
  }
  let u;
  try {
    u = new URL(String(b.url || '').trim());
  } catch {
    throw httpError(400, 'The address must be a full URL, e.g. https://example.com');
  }
  if (!['http:', 'https:'].includes(u.protocol)) throw httpError(400, 'Only http:// and https:// addresses.');
  const expect = String(b.expect || '200-399').trim();
  if (!/^\d{3}(-\d{3})?(\s*,\s*\d{3}(-\d{3})?)*$/.test(expect)) throw httpError(400, 'Expected status: e.g. 200-399 or 200,204.');
  const everySec = Math.round(Number(b.everySec) || 60);
  if (everySec < 30 || everySec > 3600) throw httpError(400, 'Check every 30 to 3600 seconds.');
  const timeoutMs = Math.round(Number(b.timeoutMs) || 10_000);
  if (timeoutMs < 1000 || timeoutMs > 30_000) throw httpError(400, 'Timeout 1000 to 30000 ms.');
  // Domain for the expiry check: empty = from the address, "-" = don't check.
  const raw = String(b.domain ?? '').trim().toLowerCase();
  // ("-" is stored as is, so editing the monitor later keeps the choice.)
  const domain = raw === '-' ? '-' : raw || domainOf(u.href);
  if (domain && domain !== '-' && !/^[a-z0-9-]+(\.[a-z0-9-]+)+$/.test(domain)) throw httpError(400, 'Domain like example.com (empty = from the address, "-" = skip the expiry check).');
  return {
    kind: 'http',
    name,
    url: u.href,
    method: b.method === 'HEAD' ? 'HEAD' : 'GET',
    expect,
    keyword: String(b.keyword || '').slice(0, 200),
    everySec,
    timeoutMs,
    domain,
    enabled: b.enabled !== false,
    siteId: b.siteId && ObjectId.isValid(String(b.siteId)) ? String(b.siteId) : null,
  };
}

async function list() {
  return monitors().find({}).sort({ name: 1 }).toArray();
}
async function get(id) {
  const m = await monitors().findOne({ _id: oid(id) });
  if (!m) throw httpError(404, 'Monitor not found.');
  return m;
}
async function create(b, by) {
  const doc = { ...clean(b), state: 'unknown', since: new Date(), fails: 0, createdBy: by, createdAt: new Date() };
  const r = await monitors().insertOne(doc);
  const m = { ...doc, _id: r.insertedId };
  schedule(m);
  return m;
}
async function update(id, b, by) {
  const c = clean(b);
  // No siteId sent at all → keep the one it has ('' / null sent = detach it from its site).
  if (!('siteId' in b)) delete c.siteId;
  // Settings changed (maybe the domain) → read the domain's expiry again on the next check.
  // An admin's edit makes an auto monitor theirs: the site sync leaves it alone from now on.
  const r = await monitors().findOneAndUpdate({ _id: oid(id) }, { $set: { ...c, auto: false, updatedBy: by, updatedAt: new Date() }, $unset: { domainExpiry: '', ...(c.kind === 'container' ? { cert: '' } : { container: '' }) } }, { returnDocument: 'after' });
  if (!r) throw httpError(404, 'Monitor not found.');
  schedule(r);
  return r;
}
async function remove(id) {
  const r = await monitors().findOneAndDelete({ _id: oid(id) });
  if (!r) throw httpError(404, 'Monitor not found.');
  unschedule(String(r._id));
  // Deleting a site's default check = "don't make one for this site again".
  if (r.auto && r.siteId && ObjectId.isValid(r.siteId)) await col('sites').updateOne({ _id: new ObjectId(r.siteId) }, { $set: { uptimeAuto: false } });
  return r;
}

// -----------------------------------------------------------------------------
// Default monitors from the sites (see the header)
// -----------------------------------------------------------------------------
/** The default check a site should have → { name, url } or null. */
function siteDefault(s) {
  if (s.healthUrl) return { name: `${s.name} — health`, url: s.healthUrl };
  if (s.domain) return { name: `${s.name} — website`, url: `https://${s.domain}/` };
  return null;
}

let syncing = Promise.resolve();
/** Bring the auto monitors in line with the sites (serialised: one sync at a time). */
function syncSites() {
  syncing = syncing.then(syncSitesNow, syncSitesNow);
  return syncing;
}
async function syncSitesNow() {
  if (!config.uptime.enabled) return { added: 0, changed: 0, removed: 0 };
  const sites = await col('sites').find({}, { projection: { name: 1, domain: 1, healthUrl: 1, uptimeAuto: 1 } }).toArray();
  const autos = await monitors().find({ auto: true }).toArray();
  const bySite = new Map(autos.map((m) => [m.siteId, m]));
  const n = { added: 0, changed: 0, removed: 0 };
  for (const s of sites) {
    const id = String(s._id);
    const want = s.uptimeAuto === false ? null : siteDefault(s);
    const have = bySite.get(id);
    bySite.delete(id);
    if (!want && have) {
      await monitors().deleteOne({ _id: have._id });
      unschedule(String(have._id));
      n.removed += 1;
    } else if (want && !have) {
      // A site that already has a monitor of its own on that address doesn't need a second one.
      if (await monitors().findOne({ siteId: id, url: want.url }, { projection: { _id: 1 } })) continue;
      const doc = { ...clean({ ...want, siteId: id }), auto: true, state: 'unknown', since: new Date(), fails: 0, createdBy: 'sites', createdAt: new Date() };
      const r = await monitors().insertOne(doc);
      schedule({ ...doc, _id: r.insertedId });
      n.added += 1;
    } else if (want && have && (have.url !== want.url || have.name !== want.name)) {
      const c = clean({ ...want, siteId: id });
      const r = await monitors().findOneAndUpdate({ _id: have._id }, { $set: { name: c.name, url: c.url, domain: c.domain, state: 'unknown', since: new Date(), fails: 0 }, $unset: { domainExpiry: '', cert: '' } }, { returnDocument: 'after' });
      if (r) schedule(r);
      n.changed += 1;
    }
  }
  // Auto monitors whose site is gone.
  for (const m of bySite.values()) {
    await monitors().deleteOne({ _id: m._id });
    unschedule(String(m._id));
    n.removed += 1;
  }
  if (n.added || n.changed || n.removed) log.info(`Uptime: site defaults — ${n.added} added, ${n.changed} changed, ${n.removed} removed`);
  return n;
}

/** An admin wants a site's default check back (after deleting it). */
async function restoreSiteDefault(siteId) {
  if (!ObjectId.isValid(String(siteId))) throw httpError(404, 'No such site.');
  const r = await col('sites').findOneAndUpdate({ _id: new ObjectId(String(siteId)) }, { $unset: { uptimeAuto: '' } }, { returnDocument: 'after' });
  if (!r) throw httpError(404, 'No such site.');
  if (!siteDefault(r)) throw httpError(400, `${r.name} has no health check URL or domain to watch — add one in the Sites app.`);
  await syncSites();
  return { name: r.name };
}

// -----------------------------------------------------------------------------
// One check
// -----------------------------------------------------------------------------
/** Request the URL (no redirects followed — a 3xx is an answer). */
function probe(m, { wantCert }) {
  return new Promise((resolve) => {
    const t0 = process.hrtime.bigint();
    const lib = m.url.startsWith('https:') ? https : http;
    let done = false;
    const finish = (r) => {
      if (done) return;
      done = true;
      resolve({ ...r, ms: Math.round(Number(process.hrtime.bigint() - t0) / 1e6) });
    };
    const req = lib.request(m.url, { method: m.method, timeout: m.timeoutMs, headers: { 'User-Agent': 'Behemoth-Uptime/1.0', Accept: '*/*' } }, (res) => {
      let cert = null;
      if (wantCert && res.socket.getPeerCertificate) {
        const c = res.socket.getPeerCertificate();
        if (c?.valid_to) cert = { validTo: new Date(c.valid_to), issuer: c.issuer?.O || c.issuer?.CN || '' };
      }
      // Keyword check needs the body (first 512 KB only).
      if (m.keyword && m.method === 'GET') {
        let body = '';
        res.setEncoding('utf8');
        res.on('data', (d) => {
          if (body.length < 512 * 1024) body += d;
        });
        res.on('end', () => finish({ status: res.statusCode, body, cert }));
        res.on('error', (e) => finish({ error: e.message, cert }));
      } else {
        res.resume();
        finish({ status: res.statusCode, cert });
      }
    });
    req.on('timeout', () => req.destroy(new Error(`no answer within ${m.timeoutMs} ms`)));
    req.on('error', (e) => finish({ error: e.code === 'CERT_HAS_EXPIRED' ? 'certificate has EXPIRED' : e.message }));
    req.end();
  });
}

/** Domain expiry from the registry (RDAP). → { expiresAt, daysLeft } or null */
async function rdap(domain) {
  try {
    // rdap.org answers 403 to Node's default User-Agent ("node") — say who we are.
    const res = await fetch(`https://rdap.org/domain/${encodeURIComponent(domain)}`, { headers: { Accept: 'application/rdap+json', 'User-Agent': 'Behemoth-Uptime/1.0' }, signal: AbortSignal.timeout(15_000) });
    if (!res.ok) return { error: `RDAP HTTP ${res.status}` };
    const d = await res.json();
    const ev = (d.events || []).find((e) => e.eventAction === 'expiration');
    if (!ev) return { error: 'the registry does not publish an expiry date' };
    const expiresAt = new Date(ev.eventDate);
    return { expiresAt, daysLeft: Math.floor((expiresAt - Date.now()) / DAY) };
  } catch (err) {
    return { error: err.message };
  }
}

/** SOC event + automation trigger (lazy: the SOC may be off). */
async function tell(type, severity, message, m, extra = {}) {
  try {
    if (config.soc.enabled) {
      const normalize = require('../soc/normalize');
      // Tagged with the site, so its alerts show up under that site in the SOC.
      await require('../soc/engine').ingest([normalize.make({ source: 'host', type, severity, message, fields: { monitor: m.name, url: m.url, ...(m.siteId ? { siteId: m.siteId } : {}), ...extra } })]);
    }
    require('../soc/bus').publish(type, { monitor: m.name, url: m.url, ...(m.siteId ? { siteId: m.siteId } : {}), severity, message, ...extra, by: 'uptime' });
  } catch (err) {
    log.warn(`Uptime ${type} for ${m.name}: ${err.message}`);
  }
}

/**
 * A container monitor's check: up = running, not restarting, and not
 * "unhealthy" ("starting" counts as up — the image's HEALTHCHECK hasn't
 * decided yet). No HTTP status: `status` stays null.
 */
async function probeContainer(m) {
  const t0 = Date.now();
  try {
    const c = await require('../services/vessels').containerState(m.container, 'uptime');
    const ms = Date.now() - t0;
    if (c.restarting) return { ms, error: 'restarting over and over (crash loop)' };
    if (!c.running) return { ms, error: `not running (${c.status}${c.exitCode != null ? `, exit code ${c.exitCode}` : ''})` };
    if (c.health === 'unhealthy') return { ms, error: "Docker's health check says unhealthy" };
    return { ms, ok: true };
  } catch (err) {
    return { ms: Date.now() - t0, error: err.status === 404 ? `no container called ${m.container}` : err.message };
  }
}

async function check(m) {
  const now = new Date();
  const isContainer = m.kind === 'container';
  const wantCert = !isContainer && m.url.startsWith('https:') && (!m.cert?.checkedAt || now - new Date(m.cert.checkedAt) > 3600_000);
  const r = isContainer ? await probeContainer(m) : await probe(m, { wantCert });
  let ok = isContainer ? Boolean(r.ok) : !r.error && parseExpect(m.expect).some(([a, b]) => r.status >= a && r.status <= b);
  let error = r.error || (ok ? null : `HTTP ${r.status} (expected ${m.expect})`);
  if (ok && m.keyword && r.body !== undefined && !r.body.includes(m.keyword)) {
    ok = false;
    error = `"${m.keyword}" not found on the page`;
  }
  await checks().insertOne({ monitorId: m._id, t: now, ok, status: r.status || null, ms: r.ms, error });
  const day = now.toISOString().slice(0, 10);
  await daily().updateOne({ monitorId: m._id, day }, { $inc: { n: 1, ok: ok ? 1 : 0 }, $setOnInsert: { date: new Date(`${day}T00:00:00Z`) } }, { upsert: true });

  const $set = { lastCheck: { t: now, ok, status: r.status || null, ms: r.ms, error } };
  const fails = ok ? 0 : (m.fails || 0) + 1;
  $set.fails = fails;
  const threshold = config.uptime.failThreshold;

  // Up ↔ down
  if (!ok && fails >= threshold && m.state !== 'down') {
    Object.assign($set, { state: 'down', since: now });
    await outages().insertOne({ monitorId: m._id, name: m.name, url: m.url, start: now, end: null, reason: error });
    await tell('uptime.down', 'high', `${m.name} is DOWN: ${error} (${fails} checks in a row)`, m, { error });
  } else if (ok && m.state !== 'up') {
    const was = m.state;
    Object.assign($set, { state: 'up', since: now });
    if (was === 'down') {
      const o = await outages().findOneAndUpdate({ monitorId: m._id, end: null }, { $set: { end: now } }, { sort: { start: -1 }, returnDocument: 'after' });
      const mins = o ? Math.round((now - o.start) / 60000) : null;
      await tell('uptime.up', 'info', `${m.name} is back UP${mins != null ? ` after ${mins} min` : ''}`, m, { downMinutes: mins });
    }
  }

  // Certificate (hourly)
  if (r.cert) {
    const daysLeft = Math.floor((r.cert.validTo - now) / DAY);
    $set.cert = { validTo: r.cert.validTo, daysLeft, issuer: r.cert.issuer, checkedAt: now };
    if (daysLeft < config.uptime.certWarnDays) await warnOnce(m, 'cert', `${m.name}: HTTPS certificate expires in ${daysLeft} day(s) (${r.cert.issuer})`, daysLeft < 7 ? 'high' : 'medium', { daysLeft });
  }
  // Domain (daily; a failed look-up is tried again after an hour)
  const domainAge = m.domainExpiry?.checkedAt ? now - new Date(m.domainExpiry.checkedAt) : Infinity;
  if (m.domain && m.domain !== '-' && domainAge > (m.domainExpiry?.error ? 3600_000 : DAY)) {
    const d = await rdap(m.domain);
    $set.domainExpiry = { ...d, checkedAt: now };
    if (d.daysLeft != null && d.daysLeft < config.uptime.domainWarnDays) await warnOnce(m, 'domain', `${m.domain} (domain) expires in ${d.daysLeft} day(s) — renew it at the registrar`, d.daysLeft < 7 ? 'critical' : 'high', { daysLeft: d.daysLeft, domain: m.domain });
  }
  await monitors().updateOne({ _id: m._id }, { $set });
}

/** "Expires soon" at most once a day per monitor + kind. */
async function warnOnce(m, kind, message, severity, extra) {
  const key = `warned.${kind}`;
  const last = m.warned?.[kind];
  if (last && Date.now() - new Date(last) < DAY) return;
  await monitors().updateOne({ _id: m._id }, { $set: { [key]: new Date() } });
  await tell('uptime.expiring', severity, message, m, { kind, ...extra });
}

// -----------------------------------------------------------------------------
// Scheduling: one timer per monitor
// -----------------------------------------------------------------------------
const timers = new Map();
const running = new Set();

function unschedule(id) {
  clearInterval(timers.get(id));
  timers.delete(id);
}

function schedule(m) {
  const id = String(m._id);
  unschedule(id);
  if (!m.enabled) return;
  // Switched off in the App Store → no timers at all (stop() cleared them; start() makes them again).
  if (!require('../services/apps').isEnabled('uptime')) return;
  const run = async () => {
    if (running.has(id)) return; // previous check still waiting for a timeout
    // Switched off in the App Store → no checks (monitors and history are kept).
    if (!require('../services/apps').isEnabled('uptime')) return;
    running.add(id);
    try {
      const fresh = await monitors().findOne({ _id: m._id });
      if (fresh?.enabled) await check(fresh);
    } catch (err) {
      log.warn(`Uptime check ${m.name}: ${err.message}`);
    } finally {
      running.delete(id);
    }
  };
  // First check soon (spread out a little), then every everySec.
  setTimeout(run, 2000 + Math.random() * 3000).unref();
  timers.set(id, setInterval(run, m.everySec * 1000).unref());
}

/** Run one check right now (the "Check now" button). */
async function checkNow(id) {
  const m = await get(id);
  await check(m);
  return get(id);
}

// -----------------------------------------------------------------------------
// Stats for the window
// -----------------------------------------------------------------------------
async function stats(id, { hours = 24 } = {}) {
  const m = await get(id);
  const h = Math.max(1, Math.min(Number(hours) || 24, 24 * 30));
  const since = new Date(Date.now() - h * 3600_000);
  // ≤ ~300 points: average the response time per bucket.
  const bucketMs = Math.max(60_000, Math.ceil((h * 3600_000) / 300 / 60_000) * 60_000);
  const [points, recentOutages, recent] = await Promise.all([
    checks()
      .aggregate([
        { $match: { monitorId: m._id, t: { $gte: since } } },
        { $group: { _id: { $subtract: [{ $toLong: '$t' }, { $mod: [{ $toLong: '$t' }, bucketMs] }] }, ms: { $avg: { $cond: ['$ok', '$ms', null] } }, fails: { $sum: { $cond: ['$ok', 0, 1] } }, n: { $sum: 1 } } },
        { $sort: { _id: 1 } },
      ])
      .toArray(),
    outages().find({ monitorId: m._id }).sort({ start: -1 }).limit(20).toArray(),
    checks().find({ monitorId: m._id }).sort({ t: -1 }).limit(30).toArray(),
  ]);
  return { monitor: m, hours: h, points: points.map((p) => ({ t: p._id, ms: p.ms == null ? null : Math.round(p.ms), fails: p.fails, n: p.n })), outages: recentOutages, recent };
}

/**
 * The last `days` days per monitor → { [monitorId]: [{ day, pct|null }] }
 * (oldest first; null = no checks that day). For the status pages.
 */
async function days(monitorIds, n = 90) {
  const since = new Date(Date.now() - (n - 1) * DAY).toISOString().slice(0, 10);
  const rows = await daily()
    .find({ monitorId: { $in: monitorIds.map((x) => oid(x)) }, day: { $gte: since } })
    .toArray();
  const by = new Map(rows.map((r) => [`${r.monitorId}:${r.day}`, r]));
  const out = {};
  for (const id of monitorIds) {
    out[String(id)] = Array.from({ length: n }, (_, i) => {
      const day = new Date(Date.now() - (n - 1 - i) * DAY).toISOString().slice(0, 10);
      const r = by.get(`${id}:${day}`);
      return { day, pct: r && r.n ? Math.round((r.ok / r.n) * 10000) / 100 : null };
    });
  }
  return out;
}

/** Uptime % per monitor for 24 h / 7 d / 30 d (one aggregation). */
async function summary({ site } = {}) {
  const now = Date.now();
  const rows = await checks()
    .aggregate([
      { $match: { t: { $gte: new Date(now - 30 * DAY) } } },
      {
        $group: {
          _id: '$monitorId',
          n30: { $sum: 1 },
          ok30: { $sum: { $cond: ['$ok', 1, 0] } },
          n7: { $sum: { $cond: [{ $gte: ['$t', new Date(now - 7 * DAY)] }, 1, 0] } },
          ok7: { $sum: { $cond: [{ $and: ['$ok', { $gte: ['$t', new Date(now - 7 * DAY)] }] }, 1, 0] } },
          n1: { $sum: { $cond: [{ $gte: ['$t', new Date(now - DAY)] }, 1, 0] } },
          ok1: { $sum: { $cond: [{ $and: ['$ok', { $gte: ['$t', new Date(now - DAY)] }] }, 1, 0] } },
          ms1: { $avg: { $cond: [{ $and: ['$ok', { $gte: ['$t', new Date(now - DAY)] }] }, '$ms', null] } },
        },
      },
    ])
    .toArray();
  const pct = (ok, n) => (n ? Math.round((ok / n) * 10000) / 100 : null);
  const byId = Object.fromEntries(rows.map((r) => [String(r._id), { d1: pct(r.ok1, r.n1), d7: pct(r.ok7, r.n7), d30: pct(r.ok30, r.n30), avgMs: r.ms1 == null ? null : Math.round(r.ms1) }]));
  const list2 = (await list()).filter((m) => !site || m.siteId === String(site));
  return list2.map((m) => ({ ...m, uptime: byId[String(m._id)] || { d1: null, d7: null, d30: null, avgMs: null } }));
}

// -----------------------------------------------------------------------------
// Start-up
// -----------------------------------------------------------------------------
async function start() {
  if (!config.uptime.enabled) return;
  await Promise.all([
    checks().createIndex({ monitorId: 1, t: -1 }),
    checks().createIndex({ t: 1 }, { expireAfterSeconds: 35 * 86400 }),
    outages().createIndex({ monitorId: 1, start: -1 }),
    outages().createIndex({ start: 1 }, { expireAfterSeconds: 365 * 86400 }),
    daily().createIndex({ monitorId: 1, day: 1 }, { unique: true }),
    daily().createIndex({ date: 1 }, { expireAfterSeconds: 400 * 86400 }),
  ]);
  // The day counters start empty (new in v0.2): fill them from the checks kept.
  if ((await daily().estimatedDocumentCount()) === 0) {
    const rows = await checks()
      .aggregate([{ $group: { _id: { m: '$monitorId', day: { $dateToString: { format: '%Y-%m-%d', date: '$t' } } }, n: { $sum: 1 }, ok: { $sum: { $cond: ['$ok', 1, 0] } } } }])
      .toArray();
    if (rows.length) await daily().insertMany(rows.map((r) => ({ monitorId: r._id.m, day: r._id.day, date: new Date(`${r._id.day}T00:00:00Z`), n: r.n, ok: r.ok })), { ordered: false }).catch(() => {});
  }
  // First start: monitors from UPTIME_DEFAULT_URLS (or VULN_SCAN_URLS).
  if ((await monitors().countDocuments()) === 0) {
    const urls = config.uptime.defaultUrls.length ? config.uptime.defaultUrls : config.vuln.urls;
    const seeds = urls.map((u) => ({ name: new URL(u).hostname, url: u }));
    for (const s of seeds) {
      try {
        await monitors().insertOne({ ...clean(s), state: 'unknown', since: new Date(), fails: 0, createdBy: 'setup', createdAt: new Date() });
      } catch (err) {
        log.warn(`Default monitor ${s.url}: ${err.message}`);
      }
    }
    if (seeds.length) log.info(`Uptime: ${seeds.length} default monitor(s) added`);
  }
  await monitors().createIndex({ siteId: 1 }, { sparse: true });
  for (const m of await list()) schedule(m);
  // Every site's default check (new sites since the last start, changed URLs…).
  await syncSites().catch((err) => log.warn(`Uptime site defaults: ${err.message}`));
  log.info('Uptime monitor started');
}

/** The App Store switched Uptime off: stop every check (monitors and history are kept). */
function stop() {
  for (const id of [...timers.keys()]) unschedule(id);
  log.info('Uptime monitor stopped (switched off in the App Store)');
}

module.exports = { start, stop, list, get, create, update, remove, checkNow, stats, summary, days, syncSites, restoreSiteDefault, siteDefault, parseExpect, domainOf };
