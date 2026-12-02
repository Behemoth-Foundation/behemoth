/**
 * =============================================================================
 * soc/collector.js — Reads every source, every SOC_POLL_SECONDS (default 10)
 * =============================================================================
 *   app       SOC_APP_SECURITY_LOGS files        every line (JSON lines: an
 *                                                app's security log)
 *   sites     the logs of the sites on THIS      json-ecs → security events,
 *             server (Sites app)                 nginx → probes / errors
 *                                                (other servers: the agent)
 *   console   Behemoth's own audit log           every line
 *   nginx     /var/log/nginx/access.log          probes, 4xx, 5xx, garbage
 *                                                (every request is COUNTED
 *                                                per hour in socCounters)
 *   ssh       journalctl -u ssh -u sshd          failed / unknown-user /
 *                                                accepted sign-ins
 *   ufw       journalctl -k "[UFW BLOCK]"        packets the firewall dropped,
 *                                                one event per IP per poll
 *                                                (there are thousands)
 * (Is a site up? That's the Uptime app's job — src/uptime/.)
 *
 * Files are read with the Logs app's follow() (services/logs.js — handles
 * rotation and half-written lines); journals with --after-cursor. Every
 * cursor is saved in socState after each poll, so a restart carries on
 * where it stopped: nothing is read twice, nothing is lost.
 *
 * The FIRST poll of a source (no saved cursor) reads a short backfill — the
 * last 500 lines of a file, the last 24 h of SSH, the last hour of UFW — so
 * the dashboard isn't empty on day one. Backfill events go through the rules
 * (alerts are raised) but never trigger an automatic block: an attack from
 * yesterday isn't a reason to block today without a person looking.
 * =============================================================================
 */

const { execFile } = require('node:child_process');
const config = require('../config/env');
const logs = require('../services/logs');
const store = require('./store');
const normalize = require('./normalize');
const engine = require('./engine');
const log = require('../utils/logger')('soc');

const isLinux = process.platform === 'linux';
const MAX_PER_POLL = 5000; // per source — a flood can't stall the loop

/** Per-source status for the dashboard: { available, reason, lastAt, lastError, kept }. */
const status = {};
const mark = (id, patch) => {
  status[id] = { ...(status[id] || { kept: 0 }), ...patch };
};

// -----------------------------------------------------------------------------
// Files (via the Logs app's follow())
// -----------------------------------------------------------------------------
async function readFile(id) {
  const key = `cursor:${id}`;
  const cursor = await store.getState(key);
  let r;
  try {
    r = await logs.follow(id, cursor);
  } catch (err) {
    mark(id, { available: false, reason: err.message });
    return { lines: [], backfill: false };
  }
  await store.setState(key, r.cursor);
  mark(id, { available: true, reason: undefined });
  // reset = first read (no cursor) or the file was rotated. Only the very
  // first read counts as backfill; after a rotation the lines are new.
  return { lines: r.lines.slice(-MAX_PER_POLL), backfill: !cursor };
}

// -----------------------------------------------------------------------------
// Journals
// -----------------------------------------------------------------------------
function journalctl(args) {
  return new Promise((resolve) => {
    execFile('journalctl', ['-o', 'json', '--no-pager', ...args], { timeout: 30_000, maxBuffer: 64 * 1024 * 1024, env: { PATH: process.env.PATH, LANG: 'C' } }, (err, stdout, stderr) => {
      resolve({ ok: !err || Boolean(stdout), stdout: String(stdout || ''), stderr: String(stderr || err?.message || '') });
    });
  });
}

/** New journal entries for a source: { entries: [{ msg, tMs }], backfill }. */
async function readJournal(id, match, firstSince) {
  if (!isLinux) {
    mark(id, { available: false, reason: 'The system journal is a Linux feature.' });
    return { entries: [], backfill: false };
  }
  const key = `cursor:${id}`;
  const cursor = await store.getState(key);
  const r = await journalctl([...match, ...(cursor ? [`--after-cursor=${cursor}`] : ['--since', firstSince])]);
  if (!r.ok) {
    mark(id, { available: false, reason: /permission|not seeing/i.test(r.stderr) ? 'No permission to read the journal (deploy.sh adds Behemoth\'s user to the "adm" group).' : `journalctl failed: ${r.stderr.trim().slice(0, 200)}` });
    return { entries: [], backfill: false };
  }
  const entries = [];
  let last = null;
  for (const line of r.stdout.split('\n')) {
    if (!line) continue;
    let e;
    try {
      e = JSON.parse(line);
    } catch {
      continue;
    }
    last = e.__CURSOR || last;
    let msg = e.MESSAGE;
    if (Array.isArray(msg)) msg = Buffer.from(msg).toString('utf8');
    entries.push({ msg: String(msg || ''), tMs: Math.round(Number(e.__REALTIME_TIMESTAMP) / 1000) });
  }
  if (last) await store.setState(key, last);
  mark(id, { available: true, reason: undefined });
  return { entries: entries.slice(-MAX_PER_POLL * 4), backfill: !cursor };
}

// -----------------------------------------------------------------------------
// Hourly request totals (nginx) — $inc per hour bucket
// -----------------------------------------------------------------------------
async function countRequests(byHour) {
  const ops = [];
  for (const [hour, c] of byHour) {
    ops.push({ updateOne: { filter: { _id: `nginx:${hour}` }, update: { $inc: c, $setOnInsert: { at: new Date(hour), kind: 'nginx' } }, upsert: true } });
  }
  if (ops.length) await store.counters().bulkWrite(ops, { ordered: false });
}

// -----------------------------------------------------------------------------
// One poll
// -----------------------------------------------------------------------------
async function pollSources() {
  const batches = [];

  for (const [id, source] of [
    ...logs.appSecuritySources().map((s) => [s.id, 'app']),
    ['console-audit', 'console'],
  ]) {
    const { lines, backfill } = await readFile(id);
    const evs = lines.map((l) => (l.json ? normalize.fromJson(l.json, source) : null)).filter(Boolean);
    batches.push({ id, events: evs, backfill });
  }

  // The logs of the sites on this server (Sites app): security events in
  // JSON lines (ECS or flat) and nginx access logs — tagged with the site.
  for (const s of await logs.siteSources()) {
    if (s.siteFormat !== 'json-ecs' && s.siteFormat !== 'nginx') continue;
    const { lines, backfill } = await readFile(s.id);
    const tag = (ev) => (ev ? ((ev.fields = { ...(ev.fields || {}), siteId: s.siteId }), ev) : null);
    const evs = s.siteFormat === 'nginx' ? lines.map((l) => tag(normalize.fromNginx(l.text).event)) : lines.map((l) => (l.json ? tag(normalize.fromJson(l.json, 'app')) : null));
    batches.push({ id: s.id, events: evs.filter(Boolean), backfill });
  }
  {
    const { lines, backfill } = await readFile('nginx-access');
    const evs = [];
    const byHour = new Map();
    for (const l of lines) {
      const { status: code, event } = normalize.fromNginx(l.text);
      if (code) {
        const hour = new Date(Math.floor((l.t || Date.now()) / 3_600_000) * 3_600_000).toISOString();
        const c = byHour.get(hour) || { total: 0, s2: 0, s3: 0, s4: 0, s5: 0 };
        c.total += 1;
        c[`s${String(code)[0]}`] = (c[`s${String(code)[0]}`] || 0) + 1;
        byHour.set(hour, c);
      }
      if (event) evs.push(event);
    }
    await countRequests(byHour);
    batches.push({ id: 'nginx-access', events: evs, backfill });
  }

  {
    const { entries, backfill } = await readJournal('ssh', ['-u', 'ssh', '-u', 'sshd'], '24 hours ago');
    batches.push({ id: 'ssh', events: entries.map((e) => normalize.fromSsh(e.msg, e.tMs)).filter(Boolean), backfill });
  }

  {
    const { entries, backfill } = await readJournal('ufw', ['-k'], '1 hour ago');
    // Aggregate: one event per source IP per poll.
    const byIp = new Map();
    for (const e of entries) {
      const p = normalize.parseUfw(e.msg);
      if (!p) continue;
      const a = byIp.get(p.ip) || { count: 0, ports: new Set(), protos: new Set(), first: e.tMs, last: e.tMs };
      a.count += 1;
      if (p.port) a.ports.add(p.port);
      a.protos.add(p.proto);
      a.last = Math.max(a.last, e.tMs);
      byIp.set(p.ip, a);
    }
    const evs = [...byIp].map(([ip, a]) => {
      const ports = [...a.ports].sort((x, y) => x - y);
      return normalize.make({
        t: new Date(a.last),
        source: 'ufw',
        type: 'ufw.blocked',
        severity: 'info',
        srcip: ip,
        message: `Firewall dropped ${a.count} packet${a.count === 1 ? '' : 's'}${ports.length ? ` (port${ports.length === 1 ? '' : 's'} ${ports.slice(0, 8).join(', ')}${ports.length > 8 ? '…' : ''})` : ''}`,
        fields: { count: a.count, ports: ports.slice(0, 50), distinctPorts: ports.length, protos: [...a.protos], first: new Date(a.first) },
      });
    });
    batches.push({ id: 'ufw', events: evs, backfill });
  }

  for (const b of batches) {
    if (!b.events.length) continue;
    b.events.sort((x, y) => x.t - y.t);
    await engine.ingest(b.events, { backfill: b.backfill });
    mark(b.id, { lastAt: Date.now(), kept: (status[b.id]?.kept || 0) + b.events.length });
  }
}

// -----------------------------------------------------------------------------
// The loop (never two polls at once; one failure never stops it)
// -----------------------------------------------------------------------------
let timer = null;
let running = false;
let stopped = false;

async function tick() {
  if (running || stopped) return;
  running = true;
  try {
    await pollSources();
    mark('collector', { lastAt: Date.now(), lastError: undefined });
  } catch (err) {
    log.warn(`SOC poll failed: ${err.message}`);
    mark('collector', { lastError: err.message, lastErrorAt: Date.now() });
  } finally {
    running = false;
    if (!stopped) timer = setTimeout(tick, config.soc.pollSeconds * 1000);
  }
}

function start() {
  stopped = false;
  timer = setTimeout(tick, 2000);
}

function stop() {
  stopped = true;
  clearTimeout(timer);
}

module.exports = { start, stop, status: () => status, tick };
