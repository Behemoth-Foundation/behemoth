/**
 * =============================================================================
 * services/logs.js — The log sources the Logs window can show
 * =============================================================================
 * A FIXED list (never a path from the browser — browsing the disk is the
 * Files app's job):
 *
 *   Behemoth output / errors         PM2's log files for Behemoth itself
 *   Behemoth audit log               server/logs/behemoth-audit.json
 *   App security events              each file in SOC_APP_SECURITY_LOGS
 *                                    (JSON lines; ids app-security-1, -2…)
 *   Nginx access / errors            /var/log/nginx/access.log, error.log
 *   System journal                   journalctl (all, and one per service in
 *                                    BEHEMOTH_SYSTEMD_UNITS)
 *   Site: <name> → its log files     the files listed with a site ON THIS
 *                                    SERVER (site-<id>-<n>)
 *   Site: <name> → Security events   what the SOC received for that site
 *                                    (site-<id>-soc) — for a site on ANOTHER
 *                                    server this is how its logs are seen:
 *                                    its agent ships the lines, the SOC keeps
 *                                    the ones it understands (one line per
 *                                    event: its original text, or its
 *                                    message). Kept as long as the SOC keeps
 *                                    events (SOC_EVENT_RETENTION_DAYS).
 * list({ site }) → only that site's sources.
 *
 * Reading a FILE source:
 *   tail(id, n)            the last n lines, read backwards in 64 KB chunks
 *                          (a 2 GB log costs the same as a small one)
 *   older(id, before, n)   n more lines before byte offset `before`
 *   follow(id, cursor)     everything appended since `cursor`
 *                          ("<inode>:<byte offset>"). A new inode or a
 *                          smaller file = the log was rotated / truncated →
 *                          { reset: true } and a fresh tail.
 * Only whole lines are returned (a half-written last line waits for the
 * next poll). Each line is cut at 4,000 characters.
 *
 * Reading the JOURNAL: journalctl -o json, followed with --after-cursor.
 *
 * Every line becomes { t, level, text } (+ `json` for JSON-line logs) so the
 * window can colour and filter it: level = error | warn | info | debug,
 * worked out from the format (app logs' "INFO [scope]", JSON "severity", nginx
 * "[error]" or the HTTP status, journal PRIORITY, or words like "error").
 *
 * Permissions: Nginx's logs and the journal are readable by the "adm" group
 * on Ubuntu — deploy.sh adds the app user to it.
 * =============================================================================
 */

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFile } = require('node:child_process');
const config = require('../config/env');

const CHUNK = 64 * 1024;
const MAX_LINE = 4000;
const MAX_FOLLOW_BYTES = 512 * 1024; // more than this since the last poll → jump to the newest part
const isLinux = process.platform === 'linux';

const httpError = (status, message) => Object.assign(new Error(message), { status });

// -----------------------------------------------------------------------------
// The sources
// -----------------------------------------------------------------------------

/** PM2 log file paths for an app (from `pm2 jlist`), cached 60 s. */
let pm2Paths = { at: 0, byApp: {} };
function pm2LogPaths() {
  if (Date.now() - pm2Paths.at < 60_000) return Promise.resolve(pm2Paths.byApp);
  return new Promise((resolve) => {
    const env = { PATH: process.env.PATH, HOME: process.env.HOME };
    if (process.env.PM2_HOME) env.PM2_HOME = process.env.PM2_HOME;
    execFile(config.selfRestart.pm2Bin, ['jlist'], { env, timeout: 15_000, maxBuffer: 8 * 1024 * 1024 }, (err, stdout) => {
      const byApp = {};
      if (!err) {
        try {
          const out = String(stdout);
          for (const a of JSON.parse(out.slice(out.indexOf('[')))) {
            byApp[a.name] = { out: a.pm2_env?.pm_out_log_path, err: a.pm2_env?.pm_err_log_path };
          }
        } catch {
          /* no PM2 info */
        }
      }
      pm2Paths = { at: Date.now(), byApp };
      resolve(byApp);
    });
  });
}

/** PM2's default log path when PM2 itself can't be asked. */
const pm2Default = (app, which) => path.join(process.env.PM2_HOME || path.join(os.homedir(), '.pm2'), 'logs', `${app}-${which}.log`);

/** One source per SOC_APP_SECURITY_LOGS file: app-security-1, app-security-2… */
function appSecuritySources() {
  return config.soc.appSecurityLogs.map((file, i) => ({ id: `app-security-${i + 1}`, group: 'App security logs', name: path.basename(file), kind: 'file', file: path.resolve(file), format: 'json' }));
}

/**
 * The logs of the sites ON THIS SERVER (Sites app) — one source per log:
 * site-<siteId>-<n>. Sites on other servers are shipped by their agent.
 * The SOC collector reads the json-ecs and nginx ones too.
 */
const SITE_FORMAT = { nginx: 'nginx-access', 'json-ecs': 'json', syslog: 'plain', plain: 'plain' };
async function siteSources() {
  let list = [];
  try {
    list = await require('../config/db').getClient().db().collection('sites').find({}, { projection: { name: 1, logs: 1, location: 1 } }).sort({ name: 1 }).toArray();
  } catch {
    return [];
  }
  return list.flatMap((s) => [
    // Files: only for sites on this server (another server's files are read by its agent).
    ...(s.location === 'agent' ? [] : (s.logs || []).map((l, i) => ({ id: `site-${s._id}-${i}`, group: `Site: ${s.name}`, name: l.label || path.basename(l.path), kind: 'file', file: l.path, format: SITE_FORMAT[l.format] || 'plain', siteId: String(s._id), siteFormat: l.format }))),
    // What the SOC has for it — every site.
    { id: `site-${s._id}-soc`, group: `Site: ${s.name}`, name: s.location === 'agent' ? 'Shipped by its agent (SOC)' : 'Security events (SOC)', kind: 'soc', siteId: String(s._id) },
  ]);
}

/** Every source with where it lives. Rebuilt on each request (cheap). */
async function sources() {
  const pm2 = await pm2LogPaths();
  const self = pm2[config.pm2SelfApp] || {};
  const list = [
    { id: 'console-out', group: 'Behemoth', name: 'Output', kind: 'file', file: self.out || pm2Default(config.pm2SelfApp, 'out'), format: 'app' },
    { id: 'console-err', group: 'Behemoth', name: 'Errors', kind: 'file', file: self.err || pm2Default(config.pm2SelfApp, 'error'), format: 'app' },
    { id: 'console-audit', group: 'Behemoth', name: 'Audit log', kind: 'file', file: config.auditFile, format: 'json' },
    // App security logs (SOC_APP_SECURITY_LOGS) — read by the SOC collector too.
    ...appSecuritySources(),
    ...(await siteSources()),
    { id: 'nginx-access', group: 'Nginx', name: 'Access', kind: 'file', file: '/var/log/nginx/access.log', format: 'nginx-access' },
    { id: 'nginx-error', group: 'Nginx', name: 'Errors', kind: 'file', file: '/var/log/nginx/error.log', format: 'nginx-error' },
    { id: 'journal', group: 'System journal', name: 'Everything', kind: 'journal', unit: null },
    ...config.systemdUnits.map((u) => ({ id: `journal-${u}`, group: 'System journal', name: u, kind: 'journal', unit: `${u}.service` })),
  ];
  for (const s of list) {
    if (s.kind === 'soc') {
      s.available = config.soc.enabled;
      if (!s.available) s.reason = 'The SOC is switched off (SOC_ENABLED=false).';
      continue;
    }
    if (s.kind === 'journal') {
      s.available = isLinux;
      if (!isLinux) s.reason = 'The system journal is a Linux feature.';
      continue;
    }
    try {
      fs.accessSync(s.file, fs.constants.R_OK);
      s.available = true;
      s.size = fs.statSync(s.file).size;
    } catch (err) {
      s.available = false;
      s.reason = err.code === 'EACCES' ? 'No permission to read it (deploy.sh adds Behemoth\'s user to the "adm" group).' : "This log doesn't exist here (yet).";
    }
  }
  return list;
}

async function source(id) {
  const s = (await sources()).find((x) => x.id === id);
  if (!s) throw httpError(404, 'Unknown log.');
  if (!s.available) throw httpError(404, s.reason);
  return s;
}

/** What the window lists (no file paths shown beyond the name). site = an id → only its sources. */
async function list({ site } = {}) {
  const all = await sources();
  const picked = site ? all.filter((s) => s.siteId === String(site)) : all;
  return {
    sources: picked.map(({ id, group, name, kind, available, reason, size, file, unit, siteId }) => ({ id, group, name, kind, available, reason, size, siteId: siteId || null, where: file || (unit ? `journalctl -u ${unit}` : kind === 'soc' ? 'the SOC (security events)' : 'journalctl') })),
  };
}

// -----------------------------------------------------------------------------
// Turning a line into { t, level, text }
// -----------------------------------------------------------------------------
const NGINX_MONTHS = { Jan: 0, Feb: 1, Mar: 2, Apr: 3, May: 4, Jun: 5, Jul: 6, Aug: 7, Sep: 8, Oct: 9, Nov: 10, Dec: 11 };
const SEVERITY = { critical: 'error', high: 'error', medium: 'warn', low: 'info', info: 'info' };

function guessLevel(text) {
  if (/\b(error|fatal|exception|crash(ed)?|failed|uncaught)\b/i.test(text)) return 'error';
  if (/\b(warn(ing)?|deprecated|refused|denied)\b/i.test(text)) return 'warn';
  return 'info';
}

function parseLine(raw, format) {
  const text = raw.length > MAX_LINE ? `${raw.slice(0, MAX_LINE)} …[cut]` : raw;
  if (format === 'json') {
    try {
      const j = JSON.parse(raw);
      const parts = [j.event, j.srcuser && `user=${j.srcuser}`, j.srcip && `ip=${j.srcip}`, j.target && `target=${j.target}`, j.message].filter(Boolean);
      return { t: Date.parse(j.timestamp) || null, level: SEVERITY[j.severity] || 'info', text: parts.join(' · ') || text, json: j };
    } catch {
      return { t: null, level: guessLevel(text), text };
    }
  }
  if (format === 'app') {
    // utils/logger.js style: "2026-10-30T14:02:11.123Z INFO  [scope] message"
    const m = raw.match(/^(\d{4}-\d\d-\d\dT[\d:.]+Z)\s+(DEBUG|INFO|WARN|ERROR)\s+(.*)$/);
    if (m) return { t: Date.parse(m[1]), level: m[2].toLowerCase(), text: m[3].slice(0, MAX_LINE) };
    // morgan request lines: "GET /api/jobs 200 12.3 ms - 512"
    const h = raw.match(/\b(GET|POST|PUT|PATCH|DELETE|HEAD|OPTIONS) \S+ (\d{3})\b/);
    if (h) return { t: null, level: h[2] >= 500 ? 'error' : h[2] >= 400 ? 'warn' : 'info', text };
    return { t: null, level: guessLevel(text), text };
  }
  if (format === 'nginx-access') {
    // combined: ip - user [30/Oct/2026:14:02:11 +0000] "GET / HTTP/2.0" 200 …
    const m = raw.match(/\[(\d\d)\/(\w{3})\/(\d{4}):(\d\d):(\d\d):(\d\d) ([+-]\d{4})\] "[^"]*" (\d{3})/);
    if (m) {
      const [, d, mon, y, hh, mm, ss, tz, status] = m;
      const offsetMin = (tz[0] === '-' ? -1 : 1) * (Number(tz.slice(1, 3)) * 60 + Number(tz.slice(3)));
      const t = Date.UTC(Number(y), NGINX_MONTHS[mon], Number(d), Number(hh), Number(mm), Number(ss)) - offsetMin * 60_000;
      return { t, level: status >= 500 ? 'error' : status >= 400 ? 'warn' : 'info', text };
    }
    return { t: null, level: 'info', text };
  }
  if (format === 'nginx-error') {
    // 2026/10/30 14:02:11 [error] 812#812: *1 …  (server local time)
    const m = raw.match(/^(\d{4})\/(\d\d)\/(\d\d) (\d\d):(\d\d):(\d\d) \[(\w+)\]/);
    if (m) {
      const lvl = m[7];
      const level = /emerg|alert|crit|error/.test(lvl) ? 'error' : lvl === 'warn' ? 'warn' : lvl === 'debug' ? 'debug' : 'info';
      return { t: new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3]), Number(m[4]), Number(m[5]), Number(m[6])).getTime(), level, text };
    }
    return { t: null, level: guessLevel(text), text };
  }
  return { t: null, level: guessLevel(text), text };
}

// -----------------------------------------------------------------------------
// Files
// -----------------------------------------------------------------------------

/**
 * Read up to n whole lines ending at byte `end` (exclusive), walking
 * backwards. Returns { lines: [raw…], start } — start = byte offset of the
 * first returned line.
 */
function readBackwards(file, end, n) {
  const fd = fs.openSync(file, 'r');
  try {
    let pos = end;
    let buf = Buffer.alloc(0);
    let newlines = 0;
    while (pos > 0 && newlines <= n) {
      const size = Math.min(CHUNK, pos);
      pos -= size;
      const chunk = Buffer.alloc(size);
      fs.readSync(fd, chunk, 0, size, pos);
      buf = Buffer.concat([chunk, buf]);
      for (const b of chunk) if (b === 10) newlines += 1;
      if (buf.length > 64 * 1024 * 1024) break; // safety: absurdly long lines
    }
    let text = buf.toString('utf8');
    let start = pos;
    // Drop a partial first line unless we reached the very start of the file.
    if (pos > 0) {
      const nl = text.indexOf('\n');
      start += Buffer.byteLength(text.slice(0, nl + 1));
      text = text.slice(nl + 1);
    }
    let lines = text.split('\n');
    if (lines[lines.length - 1] === '') lines.pop();
    if (lines.length > n) {
      const dropped = lines.slice(0, lines.length - n);
      start += dropped.reduce((sum, l) => sum + Buffer.byteLength(l) + 1, 0);
      lines = lines.slice(lines.length - n);
    }
    return { lines, start };
  } finally {
    fs.closeSync(fd);
  }
}

/** Byte offset just after the last complete line at or before `size`. */
function completeEnd(file, size) {
  if (size === 0) return 0;
  const fd = fs.openSync(file, 'r');
  try {
    let pos = size;
    const b = Buffer.alloc(1);
    // Walk back over a trailing partial line (usually 0 steps).
    for (let steps = 0; pos > 0 && steps < 1_000_000; steps += 1) {
      fs.readSync(fd, b, 0, 1, pos - 1);
      if (b[0] === 10) return pos;
      pos -= 1;
    }
    return 0;
  } finally {
    fs.closeSync(fd);
  }
}

const fileCursor = (st, offset) => `${st.ino}:${offset}`;

function fileTail(s, n) {
  const st = fs.statSync(s.file);
  const end = completeEnd(s.file, st.size);
  const { lines, start } = readBackwards(s.file, end, n);
  return { lines: lines.map((l) => parseLine(l, s.format)), cursor: fileCursor(st, end), olderBefore: start, hasOlder: start > 0 };
}

function fileOlder(s, before, n) {
  const st = fs.statSync(s.file);
  const end = Math.max(0, Math.min(Number(before) || 0, st.size));
  const { lines, start } = readBackwards(s.file, end, n);
  return { lines: lines.map((l) => parseLine(l, s.format)), olderBefore: start, hasOlder: start > 0 };
}

function fileFollow(s, cursor, n) {
  const st = fs.statSync(s.file);
  const [ino, off] = String(cursor || '').split(':');
  const offset = Number(off);
  // Rotated (new file) or truncated → start over from the new file's tail.
  if (String(st.ino) !== ino || !Number.isFinite(offset) || st.size < offset) return { reset: true, ...fileTail(s, n) };
  const end = completeEnd(s.file, st.size);
  if (end <= offset) return { lines: [], cursor: fileCursor(st, offset) };
  let from = offset;
  let skipped = false;
  if (end - from > MAX_FOLLOW_BYTES) {
    from = end - MAX_FOLLOW_BYTES;
    skipped = true;
  }
  const fd = fs.openSync(s.file, 'r');
  let text;
  try {
    const buf = Buffer.alloc(end - from);
    fs.readSync(fd, buf, 0, buf.length, from);
    text = buf.toString('utf8');
  } finally {
    fs.closeSync(fd);
  }
  let raw = text.split('\n');
  if (raw[raw.length - 1] === '') raw.pop();
  if (skipped) raw = raw.slice(1); // first one is probably cut
  return { lines: raw.map((l) => parseLine(l, s.format)), cursor: fileCursor(st, end), skipped: skipped || undefined };
}

// -----------------------------------------------------------------------------
// Journal
// -----------------------------------------------------------------------------
function journalctl(args) {
  return new Promise((resolve, reject) => {
    execFile('journalctl', ['-o', 'json', '--no-pager', ...args], { timeout: 15_000, maxBuffer: 32 * 1024 * 1024 }, (err, stdout, stderr) => {
      if (err && !stdout) return reject(httpError(500, `journalctl failed: ${String(stderr || err.message).trim().slice(0, 200)}`));
      return resolve(String(stdout));
    });
  });
}

/** journal JSON entry → line. MESSAGE may be an array of bytes (binary). */
function journalLine(e) {
  let msg = e.MESSAGE;
  if (Array.isArray(msg)) msg = Buffer.from(msg).toString('utf8');
  const who = e.SYSLOG_IDENTIFIER || e._COMM || e._SYSTEMD_UNIT || '';
  const p = Number(e.PRIORITY);
  const text = `${who ? `${who}: ` : ''}${String(msg ?? '')}`;
  return {
    t: Math.round(Number(e.__REALTIME_TIMESTAMP) / 1000) || null,
    level: p <= 3 ? 'error' : p === 4 ? 'warn' : p === 7 ? 'debug' : 'info',
    text: text.length > MAX_LINE ? `${text.slice(0, MAX_LINE)} …[cut]` : text,
  };
}

async function journalRead(s, extra) {
  const out = await journalctl([...(s.unit ? ['-u', s.unit] : []), ...extra]);
  const entries = out
    .split('\n')
    .filter(Boolean)
    .map((l) => {
      try {
        return JSON.parse(l);
      } catch {
        return null;
      }
    })
    .filter(Boolean);
  return { lines: entries.map(journalLine), cursor: entries.length ? entries[entries.length - 1].__CURSOR : null };
}

// -----------------------------------------------------------------------------
// A site's SOC events as log lines (kind 'soc')
// -----------------------------------------------------------------------------
// Cursors are event _ids (ObjectIds grow with insert time): follow = newer
// than the cursor, older = before it. Lines come oldest → newest, like files.
const SOC_LEVEL = { critical: 'error', high: 'error', medium: 'warn', low: 'info', info: 'info' };
const socEvents = () => require('../config/db').getClient().db().collection('socEvents');
function socLine(e) {
  return { t: e.t, level: SOC_LEVEL[e.severity] || 'info', text: String(e.raw || `${e.type}: ${e.message || ''}${e.srcip ? ` (${e.srcip})` : ''}`).slice(0, MAX_LINE) };
}
const oidOf = (x) => {
  const { ObjectId } = require('mongodb');
  return ObjectId.isValid(String(x)) ? new ObjectId(String(x)) : null;
};
async function socRead(s, { after, before, n }) {
  const f = { 'fields.siteId': s.siteId };
  if (after) f._id = { $gt: after };
  if (before) f._id = { $lt: before };
  const rows = await socEvents()
    .find(f, { projection: { t: 1, severity: 1, type: 1, message: 1, srcip: 1, raw: 1 } })
    .sort({ _id: after ? 1 : -1 })
    .limit(n + 1)
    .toArray();
  const more = rows.length > n;
  const page = rows.slice(0, n);
  return { more, page: after ? page : page.reverse() };
}
async function socTail(s, n) {
  const { more, page } = await socRead(s, { n });
  const last = page[page.length - 1];
  return { lines: page.map(socLine), cursor: last ? String(last._id) : 'soc:empty', olderBefore: page[0] ? String(page[0]._id) : null, hasOlder: more };
}
async function socOlder(s, before, n) {
  const b = oidOf(before);
  if (!b) return { lines: [], hasOlder: false };
  const { more, page } = await socRead(s, { before: b, n });
  return { lines: page.map(socLine), olderBefore: page[0] ? String(page[0]._id) : null, hasOlder: more };
}
async function socFollow(s, cursor, n) {
  if (cursor === 'soc:empty') {
    const r = await socTail(s, n);
    return r.lines.length ? { reset: true, ...r } : { lines: [], cursor };
  }
  const a = oidOf(cursor);
  if (!a) return { reset: true, ...(await socTail(s, n)) };
  const { more, page } = await socRead(s, { after: a, n });
  const last = page[page.length - 1];
  return { lines: page.map(socLine), cursor: last ? String(last._id) : cursor, skipped: more || undefined };
}

// -----------------------------------------------------------------------------
// Public API (routes/logs.js)
// -----------------------------------------------------------------------------
const clampN = (n) => Math.max(10, Math.min(Number(n) || 500, 5000));

async function tail(id, n) {
  const s = await source(id);
  if (s.kind === 'soc') return socTail(s, clampN(n));
  if (s.kind === 'journal') {
    const r = await journalRead(s, ['-n', String(clampN(n))]);
    return { ...r, hasOlder: false };
  }
  return fileTail(s, clampN(n));
}

async function older(id, before, n) {
  const s = await source(id);
  if (s.kind === 'soc') return socOlder(s, before, clampN(n));
  if (s.kind === 'journal') return { lines: [], hasOlder: false };
  return fileOlder(s, before, clampN(n));
}

async function follow(id, cursor) {
  const s = await source(id);
  if (s.kind === 'soc') return socFollow(s, cursor, 500);
  if (s.kind === 'journal') {
    if (!cursor) return { reset: true, ...(await journalRead(s, ['-n', '500'])) };
    const r = await journalRead(s, [`--after-cursor=${cursor}`]);
    return { lines: r.lines, cursor: r.cursor || cursor };
  }
  return fileFollow(s, cursor, 500);
}

/** For the Download button: the file path (routes stream it). Files only. */
async function filePath(id) {
  const s = await source(id);
  if (s.kind !== 'file') throw httpError(400, 'Only file logs can be downloaded.');
  return s.file;
}

module.exports = {
  appSecuritySources, siteSources, list, tail, older, follow, filePath, parseLine };
