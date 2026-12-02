/**
 * =============================================================================
 * soc/abuseipdb.js — IP reputation from AbuseIPDB (look up + report)
 * =============================================================================
 * API v2 (https://docs.abuseipdb.com):
 *   GET  https://api.abuseipdb.com/api/v2/check   ?ipAddress=&maxAgeInDays=(1-365)&verbose
 *   POST https://api.abuseipdb.com/api/v2/report  ip, categories (comma list), comment, timestamp
 *   Headers: Key: <ABUSEIPDB_API_KEY>, Accept: application/json
 *   Free ("Standard") plan: 1,000 checks + 1,000 reports a day. The same IP
 *   can only be reported once every 15 minutes (429 otherwise).
 *   Every answer carries X-RateLimit-Limit / -Remaining / -Reset (epoch s) —
 *   kept in memory and shown in the IP panel so nobody burns the quota blind.
 *
 * Cache: socIpIntel, one document per address:
 *   { _id: ip, check: { score, country, isp, usageType, domain, hostnames,
 *     isTor, totalReports, distinctUsers, lastReportedAt, isWhitelisted },
 *     checkedAt, reports: [{ t, by, categories, comment, score, auto }] }
 * A lookup younger than ABUSEIPDB_CACHE_HOURS is served from the cache (no
 * quota used) unless "refresh" is asked for.
 *
 * Safety: private / Cloudflare / trusted addresses are never looked up or
 * reported (they'd leak nothing useful and reporting our own office or
 * Cloudflare would be harmful). Comments are cut to 1,024 characters and
 * e-mail addresses are removed (AbuseIPDB asks for no personal data).
 *
 * The API key lives ONLY in server/.env (ABUSEIPDB_API_KEY) and is
 * never sent to the browser or written to any log.
 * =============================================================================
 */

const config = require('../config/env');
const store = require('./store');
const ipSafety = require('./ipSafety');
const log = require('../utils/logger')('soc');

const API = 'https://api.abuseipdb.com/api/v2';
const REPORT_GAP_MS = 15 * 60 * 1000; // AbuseIPDB: one report per IP per 15 min
const COMMENT_MAX = 1024;
const httpError = (status, message, code) => Object.assign(new Error(message), { status, code });

/** AbuseIPDB's report categories (https://www.abuseipdb.com/categories). */
const CATEGORIES = {
  1: 'DNS Compromise',
  2: 'DNS Poisoning',
  3: 'Fraud Orders',
  4: 'DDoS Attack',
  5: 'FTP Brute-Force',
  6: 'Ping of Death',
  7: 'Phishing',
  8: 'Fraud VoIP',
  9: 'Open Proxy',
  10: 'Web Spam',
  11: 'Email Spam',
  12: 'Blog Spam',
  13: 'VPN IP',
  14: 'Port Scan',
  15: 'Hacking',
  16: 'SQL Injection',
  17: 'Spoofing',
  18: 'Brute-Force',
  19: 'Bad Web Bot',
  20: 'Exploited Host',
  21: 'Web App Attack',
  22: 'SSH',
  23: 'IoT Targeted',
};

/**
 * Which categories fit which of OUR detection rules (soc/rules.js) — used to
 * pre-tick the Report form from the address's alerts, and by workflows.
 */
const RULE_CATEGORIES = {
  'ssh.bruteforce': [18, 22],
  'ssh.success_after_failures': [18, 22],
  'ssh.password_login': [22],
  'ssh.new_ip': [22],
  'app.threat': [15, 21],
  'app.success_after_failures': [18, 21],
  'app.access_abuse': [21],
  'app.access_denied_burst': [21],
  'web.scanner': [19, 21],
  'console.auth_burst': [18, 21],
  'ufw.port_scan': [14],
};

// Last rate-limit headers seen, per endpoint ('check' / 'report').
const limits = { check: null, report: null };

const isConfigured = () => Boolean(config.abuseIpDb.apiKey);

/** Why we won't send this address to AbuseIPDB — or null when it's fine. */
function refuse(raw) {
  const p = ipSafety.parse(raw);
  if (!p || p.prefix !== (p.family === 4 ? 32 : 128)) return "That isn't a single IP address.";
  if (ipSafety.isPrivate(p.text)) return 'Private / internal addresses have no public reputation.';
  if (ipSafety.isCloudflare(p.text)) return "That's a Cloudflare address (our own proxy) — not looked up or reported.";
  if (ipSafety.isTrusted(p.text)) return "That's one of our trusted addresses — not looked up or reported.";
  return null;
}

/** Remember the X-RateLimit-* headers of one answer. */
function saveLimits(kind, res) {
  const lim = Number(res.headers.get('x-ratelimit-limit'));
  const rem = Number(res.headers.get('x-ratelimit-remaining'));
  const reset = Number(res.headers.get('x-ratelimit-reset'));
  if (Number.isFinite(lim) || Number.isFinite(rem)) {
    limits[kind] = {
      limit: Number.isFinite(lim) ? lim : null,
      remaining: Number.isFinite(rem) ? rem : null,
      resetAt: Number.isFinite(reset) && reset > 0 ? new Date(reset * 1000) : null,
      at: new Date(),
    };
  }
}

/**
 * One call to AbuseIPDB. Turns its errors into plain messages:
 *   401/403 bad key · 429 out of quota / reported too recently · 422 bad input
 */
async function call(kind, method, path, { query, form } = {}) {
  if (!isConfigured()) throw httpError(503, 'AbuseIPDB is not set up — add ABUSEIPDB_API_KEY to server/.env and restart the console.', 'ABUSEIPDB_OFF');
  const url = new URL(`${API}${path}`);
  if (query) for (const [k, v] of Object.entries(query)) if (v !== undefined && v !== null) url.searchParams.set(k, String(v));
  let res;
  try {
    res = await fetch(url, {
      method,
      headers: {
        Key: config.abuseIpDb.apiKey,
        Accept: 'application/json',
        ...(form ? { 'Content-Type': 'application/x-www-form-urlencoded' } : {}),
      },
      body: form ? new URLSearchParams(form).toString() : undefined,
      signal: AbortSignal.timeout(10_000),
      redirect: 'error', // never follow a redirect with the key attached
    });
  } catch (err) {
    log.warn(`AbuseIPDB ${kind} failed: ${err.message}`);
    throw httpError(502, `Couldn't reach AbuseIPDB (${err.name === 'TimeoutError' ? 'timed out' : err.message}).`);
  }
  saveLimits(kind, res);
  let body = null;
  try {
    body = await res.json();
  } catch {
    body = null;
  }
  if (res.ok) return body?.data || {};

  const detail = body?.errors?.[0]?.detail || `HTTP ${res.status}`;
  if (res.status === 401 || res.status === 403) throw httpError(502, 'AbuseIPDB refused the API key — check ABUSEIPDB_API_KEY in server/.env.');
  if (res.status === 429) {
    const retry = Number(res.headers.get('retry-after'));
    throw httpError(429, `AbuseIPDB limit reached: ${detail}${Number.isFinite(retry) ? ` (try again in ${Math.ceil(retry / 60)} min)` : ''}`, 'ABUSEIPDB_LIMIT');
  }
  throw httpError(res.status === 422 ? 400 : 502, `AbuseIPDB: ${detail}`);
}

/** AbuseIPDB's check answer → the fields we keep. */
function slim(d) {
  return {
    score: Number(d.abuseConfidenceScore) || 0,
    countryCode: d.countryCode || null,
    countryName: d.countryName || null,
    isp: d.isp || null,
    usageType: d.usageType || null,
    domain: d.domain || null,
    hostnames: Array.isArray(d.hostnames) ? d.hostnames.slice(0, 10) : [],
    isTor: Boolean(d.isTor),
    isWhitelisted: d.isWhitelisted ?? null,
    totalReports: Number(d.totalReports) || 0,
    distinctUsers: Number(d.numDistinctUsers) || 0,
    lastReportedAt: d.lastReportedAt ? new Date(d.lastReportedAt) : null,
  };
}

/**
 * Reputation of one address.
 * @param {string} raw - IP
 * @param {{ refresh?: boolean }} [opts] - refresh = ignore the cache (uses 1 check)
 * @returns {{ ip, check, checkedAt, cached, reports, refused? }}
 */
async function lookup(raw, { refresh = false } = {}) {
  const p = ipSafety.parse(raw);
  if (!p) throw httpError(400, "That isn't an IP address.");
  const ip = p.text;
  const doc = await store.ipIntel().findOne({ _id: ip });
  const why = refuse(ip);
  if (why) return { ip, refused: why, check: null, checkedAt: null, cached: false, reports: doc?.reports || [] };

  const fresh = doc?.checkedAt && Date.now() - doc.checkedAt.getTime() < config.abuseIpDb.cacheHours * 3600 * 1000;
  if (doc?.check && fresh && !refresh) return { ip, check: doc.check, checkedAt: doc.checkedAt, cached: true, reports: doc.reports || [] };

  const data = await call('check', 'GET', '/check', { query: { ipAddress: ip, maxAgeInDays: config.abuseIpDb.maxAgeDays } });
  const check = slim(data);
  const checkedAt = new Date();
  await store.ipIntel().updateOne({ _id: ip }, { $set: { check, checkedAt } }, { upsert: true });
  return { ip, check, checkedAt, cached: false, reports: doc?.reports || [] };
}

/** Cached reputation only (never calls AbuseIPDB) — for lists / workflows' "if known". */
async function cached(ip) {
  const doc = await store.ipIntel().findOne({ _id: ipSafety.normalise(ip) }, { projection: { check: 1, checkedAt: 1 } });
  return doc?.check ? { ...doc.check, checkedAt: doc.checkedAt } : null;
}

/** Remove e-mail addresses + control characters, cut to AbuseIPDB's size. */
function cleanComment(text) {
  return String(text || '')
    .replace(/[\w.+-]+@[\w-]+(\.[\w-]+)+/g, '[email removed]')
    .replace(/[\u0000-\u0008\u000b-\u001f\u007f]/g, ' ')
    .trim()
    .slice(0, COMMENT_MAX);
}

/**
 * Report an attacker to AbuseIPDB.
 * @param {{ ip: string, categories: number[], comment?: string, timestamp?: Date,
 *           by: string, auto?: boolean }} r
 * @returns {{ ip, score, report }}
 */
async function report({ ip: raw, categories, comment, timestamp, by, auto = false }) {
  const why = refuse(raw);
  if (why) throw httpError(400, why);
  const ip = ipSafety.parse(raw).text;
  const cats = [...new Set((Array.isArray(categories) ? categories : String(categories || '').split(',')).map(Number))].filter((c) => CATEGORIES[c]);
  if (!cats.length) throw httpError(400, 'Pick at least one category.');

  // Our own copy of AbuseIPDB's 15-minute rule — a clear message, no wasted call.
  const doc = await store.ipIntel().findOne({ _id: ip }, { projection: { reports: { $slice: -1 } } });
  const last = doc?.reports?.[0];
  if (last && Date.now() - new Date(last.t).getTime() < REPORT_GAP_MS) {
    throw httpError(429, `${ip} was reported ${Math.round((Date.now() - new Date(last.t).getTime()) / 60000)} min ago — AbuseIPDB allows one report per address every 15 minutes.`, 'ABUSEIPDB_LIMIT');
  }

  const text = cleanComment(comment);
  const data = await call('report', 'POST', '/report', {
    form: {
      ip,
      categories: cats.join(','),
      ...(text ? { comment: text } : {}),
      ...(timestamp ? { timestamp: new Date(timestamp).toISOString() } : {}),
    },
  });
  const entry = { t: new Date(), by, auto: auto || undefined, categories: cats, comment: text, score: Number(data.abuseConfidenceScore) || null };
  // Keep the last 50 reports per address; refresh the cached score too.
  await store.ipIntel().updateOne(
    { _id: ip },
    { $push: { reports: { $each: [entry], $slice: -50 } }, ...(entry.score != null ? { $set: { 'check.score': entry.score } } : {}) },
    { upsert: true },
  );
  return { ip, score: entry.score, report: entry };
}

/**
 * Categories that fit the address's alerts (for the Report form's defaults).
 * @param {string[]} ruleIds
 */
function suggestCategories(ruleIds) {
  const set = new Set();
  for (const id of ruleIds || []) for (const c of RULE_CATEGORIES[id] || []) set.add(c);
  return [...set].sort((a, b) => a - b);
}

/** For the IP panel's header: is it on, and how much quota is left today. */
function status() {
  return { configured: isConfigured(), cacheHours: config.abuseIpDb.cacheHours, maxAgeDays: config.abuseIpDb.maxAgeDays, limits };
}

module.exports = { lookup, cached, report, refuse, status, suggestCategories, cleanComment, CATEGORIES, RULE_CATEGORIES };
