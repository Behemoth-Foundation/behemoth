/**
 * =============================================================================
 * soc/syslog.js — Behemoth's syslog listener (external firewalls + servers)
 * =============================================================================
 * Industry-standard ways for things Behemoth doesn't run on to send their
 * logs to the SOC:
 *   TLS   RFC 5425 (syslog over TLS) on SOC_SYSLOG_TLS_PORT (e.g. 6514):
 *         octet-counted frames ("<len> <msg>") or one message per line.
 *   UDP   plain syslog on SOC_SYSLOG_UDP_PORT (e.g. 5514) — unencrypted, for
 *         devices that can't do TLS, over a private link / VPN only.
 * Messages: RFC 5424 or RFC 3164 syslog carrying
 *   CEF (Palo Alto, FortiGate, Check Point, …)   → fw.blocked / cef.event
 *   pfSense / OPNsense filterlog                  → fw.blocked
 *   sshd                                          → ssh.* (the SSH rules)
 *   "[UFW BLOCK]" kernel lines                    → fw.blocked
 * Everything else is counted and dropped (not stored).
 *
 * Who may send: ONLY addresses listed as LOG SOURCES (Security → Log
 * sources; MongoDB socLogSources { name, address: IP or CIDR, siteId? }).
 * Anything else is disconnected / ignored at once. Events carry
 * fields.logSource (+ siteId when the source belongs to a site).
 *
 * Firewall denials are counted per address and turned into ONE fw.blocked
 * event per address every 10 s (firewalls log thousands of lines). At most
 * 20,000 events wait at once — past that, new ones are dropped (counted).
 *
 * TLS certificate: SOC_SYSLOG_TLS_CERT + _KEY, else a self-signed one made
 * once in server/data/syslog-tls (openssl) — its SHA-256 fingerprint is
 * shown in the Log sources tab so senders can pin it.
 * =============================================================================
 */

const crypto = require('node:crypto');
const dgram = require('node:dgram');
const fs = require('node:fs');
const path = require('node:path');
const tls = require('node:tls');
const { execFile } = require('node:child_process');
const { ObjectId } = require('mongodb');
const config = require('../config/env');
const db = require('../config/db');
const normalize = require('./normalize');
const ipSafety = require('./ipSafety');
const log = require('../utils/logger')('syslog');

const MAX_FRAME = 64 * 1024;
const MAX_QUEUE = 20_000;
const httpError = (status, message, code) => Object.assign(new Error(message), { status, code });
const col = () => db.getClient().db().collection('socLogSources');

// ---- who may send ---------------------------------------------------------------
let sources = { at: 0, list: [], matcher: null };
async function loadSources(force = false) {
  if (!force && Date.now() - sources.at < 30_000) return sources;
  const list = await col().find({}).toArray();
  sources = { at: Date.now(), list, byEntry: list.map((s) => ({ s, bl: ipSafety.listOf([s.address]) })) };
  return sources;
}
function sourceFor(rawIp) {
  const p = ipSafety.parse(rawIp);
  if (!p || !sources.byEntry) return null;
  const hit = sources.byEntry.find(({ bl }) => bl.check(p.ip, p.family === 4 ? 'ipv4' : 'ipv6'));
  return hit?.s || null;
}

// ---- status for the Log sources tab ------------------------------------------------
const stats = new Map(); // sourceId → { received, kept, dropped, lastAt }
const listener = { tls: { on: false }, udp: { on: false }, rejected: 0, lastRejected: null, queueDropped: 0, fingerprint: null };
const stat = (s) => {
  const k = String(s._id);
  if (!stats.has(k)) stats.set(k, { received: 0, kept: 0, dropped: 0, lastAt: null });
  return stats.get(k);
};

// ---- turning messages into events -----------------------------------------------------
const queue = [];
const fw = new Map(); // srcip → { count, ports, last, host, source }

function addFw(ip, { port, t, host, s }) {
  const key = `${String(s._id)}|${ip}`;
  const a = fw.get(key) || { ip, count: 0, ports: new Set(), last: 0, host, s };
  a.count += 1;
  if (port) a.ports.add(port);
  a.last = Math.max(a.last, t.getTime());
  fw.set(key, a);
}

const tag = (ev, s, host) => {
  ev.fields = { ...(ev.fields || {}), logSource: s.name, ...(host ? { host } : {}), ...(s.siteId ? { siteId: s.siteId } : {}) };
  return ev;
};

/** One syslog message from source s → queued event(s). → true if kept. */
function handle(raw, s) {
  const st = stat(s);
  st.received += 1;
  st.lastAt = new Date();
  const m = normalize.parseSyslog(raw);
  let ev = null;
  if (m.msg.includes('CEF:')) {
    ev = normalize.fromCef(m.msg, { t: m.t, host: m.host });
    if (ev?.type === 'fw.blocked' && ev.srcip) {
      addFw(ev.srcip, { port: ev.fields?.dport, t: ev.t, host: m.host, s });
      st.kept += 1;
      return true;
    }
  } else if (/^sshd(-session)?$/.test(m.app)) {
    ev = normalize.fromSsh(m.msg, m.t.getTime());
  } else if (m.msg.includes('[UFW BLOCK]')) {
    const p = normalize.parseUfw(m.msg);
    if (p) {
      addFw(p.ip, { port: p.port, t: m.t, host: m.host, s });
      st.kept += 1;
      return true;
    }
  } else if (m.app === 'filterlog') {
    const p = normalize.parseFilterlog(m.msg);
    if (p && (p.action === 'block' || p.action === 'reject') && ipSafety.parse(p.ip)) {
      addFw(ipSafety.normalise(p.ip), { port: p.port, t: m.t, host: m.host, s });
      st.kept += 1;
      return true;
    }
  }
  if (!ev) {
    st.dropped += 1;
    return false;
  }
  if (queue.length >= MAX_QUEUE) {
    listener.queueDropped += 1;
    st.dropped += 1;
    return false;
  }
  queue.push(tag(ev, s, m.host));
  st.kept += 1;
  return true;
}

/** Every 2 s: hand queued events to the engine; every 10 s: the firewall counts. */
let flushing = false;
let lastFw = Date.now();
async function flush() {
  if (flushing) return;
  flushing = true;
  try {
    if (Date.now() - lastFw >= 10_000 && fw.size) {
      lastFw = Date.now();
      const agg = [...fw.values()];
      fw.clear();
      for (const a of agg) {
        const ports = [...a.ports].sort((x, y) => x - y);
        queue.push(
          tag(
            normalize.make({
              t: new Date(a.last),
              source: 'external',
              type: 'fw.blocked',
              severity: 'info',
              srcip: a.ip,
              message: `${a.s.name}${a.host ? ` (${a.host})` : ''} dropped ${a.count} packet${a.count === 1 ? '' : 's'}${ports.length ? ` (port${ports.length === 1 ? '' : 's'} ${ports.slice(0, 8).join(', ')}${ports.length > 8 ? '…' : ''})` : ''}`,
              fields: { count: a.count, ports: ports.slice(0, 50), distinctPorts: ports.length },
            }),
            a.s,
            a.host,
          ),
        );
      }
    }
    if (queue.length) {
      const batch = queue.splice(0, 5000).sort((x, y) => x.t - y.t);
      await require('./engine').ingest(batch);
    }
  } catch (err) {
    log.warn(`flush failed: ${err.message}`);
  } finally {
    flushing = false;
  }
}

// ---- TLS + UDP ------------------------------------------------------------------------------
/** Split a TCP stream into messages: octet-counted ("123 <msg>") or one per line. */
function framer(onMessage) {
  let buf = Buffer.alloc(0);
  return (chunk) => {
    buf = Buffer.concat([buf, chunk]);
    for (;;) {
      if (!buf.length) return true;
      const sp = buf.indexOf(0x20);
      const lenText = sp > 0 && sp < 8 ? buf.subarray(0, sp).toString('latin1') : '';
      if (/^\d+$/.test(lenText)) {
        const len = Number(lenText);
        if (len > MAX_FRAME) return false;
        if (buf.length < sp + 1 + len) return buf.length < MAX_FRAME * 2;
        onMessage(buf.subarray(sp + 1, sp + 1 + len).toString('utf8'));
        buf = buf.subarray(sp + 1 + len);
      } else {
        const nl = buf.indexOf(0x0a);
        if (nl < 0) return buf.length <= MAX_FRAME;
        const line = buf.subarray(0, nl).toString('utf8').replace(/\r$/, '');
        if (line) onMessage(line);
        buf = buf.subarray(nl + 1);
      }
    }
  };
}

function rejected(ip) {
  listener.rejected += 1;
  listener.lastRejected = { ip, at: new Date() };
}

/** Our certificate: the configured one, else a self-made one (kept). */
function certificate() {
  const { certFile, keyFile, dir } = config.soc.syslog;
  if (certFile && keyFile) return Promise.resolve({ cert: fs.readFileSync(certFile), key: fs.readFileSync(keyFile) });
  const cert = path.join(dir, 'cert.pem');
  const key = path.join(dir, 'key.pem');
  if (fs.existsSync(cert) && fs.existsSync(key)) return Promise.resolve({ cert: fs.readFileSync(cert), key: fs.readFileSync(key) });
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  return new Promise((resolve, reject) => {
    execFile('openssl', ['req', '-x509', '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:prime256v1', '-nodes', '-days', '3650', '-subj', '/CN=behemoth-syslog', '-keyout', key, '-out', cert], { timeout: 30_000 }, (err) => {
      if (err) return reject(new Error(`couldn't make a TLS certificate (openssl): ${err.message} — set SOC_SYSLOG_TLS_CERT / _KEY`));
      fs.chmodSync(key, 0o600);
      return resolve({ cert: fs.readFileSync(cert), key: fs.readFileSync(key) });
    });
  });
}

let tlsServer = null;
let udpSocket = null;
let timer = null;

async function start() {
  const { host, tlsPort, udpPort } = config.soc.syslog;
  if (!tlsPort && !udpPort) return;
  await loadSources(true).catch(() => {});
  timer = setInterval(flush, 2000);
  timer.unref();
  setInterval(() => loadSources().catch(() => {}), 30_000).unref();

  if (tlsPort) {
    try {
      const { cert, key } = await certificate();
      listener.fingerprint = new crypto.X509Certificate(cert).fingerprint256;
      tlsServer = tls.createServer({ cert, key, minVersion: 'TLSv1.2', handshakeTimeout: 10_000 }, (sock) => {
        const ip = ipSafety.normalise(sock.remoteAddress);
        const s = sourceFor(ip);
        if (!s) {
          rejected(ip);
          return sock.destroy();
        }
        sock.setTimeout(10 * 60_000, () => sock.destroy());
        const feed = framer((msg) => handle(msg, s));
        sock.on('data', (c) => {
          if (!feed(c)) sock.destroy(); // a frame too big → not a syslog sender
        });
        sock.on('error', () => {});
      });
      // Refuse unknown senders BEFORE the TLS handshake costs anything.
      tlsServer.on('connection', (sock) => {
        if (!sourceFor(ipSafety.normalise(sock.remoteAddress))) {
          rejected(ipSafety.normalise(sock.remoteAddress));
          sock.destroy();
        }
      });
      tlsServer.on('tlsClientError', () => {});
      await new Promise((res, rej) => {
        tlsServer.once('error', rej);
        tlsServer.listen(tlsPort, host, res);
      });
      listener.tls = { on: true, port: tlsPort };
      log.info(`syslog over TLS on port ${tlsPort}`);
    } catch (err) {
      listener.tls = { on: false, port: tlsPort, error: err.message };
      log.warn(`syslog TLS listener: ${err.message}`);
    }
  }
  if (udpPort) {
    try {
      udpSocket = dgram.createSocket({ type: host.includes(':') ? 'udp6' : 'udp4', ipv6Only: false });
      udpSocket.on('message', (msg, rinfo) => {
        const ip = ipSafety.normalise(rinfo.address);
        const s = sourceFor(ip);
        if (!s) return rejected(ip);
        if (msg.length <= MAX_FRAME) handle(msg.toString('utf8'), s);
        return undefined;
      });
      await new Promise((res, rej) => {
        udpSocket.once('error', rej);
        udpSocket.bind(udpPort, host, res);
      });
      listener.udp = { on: true, port: udpPort };
      log.info(`syslog over UDP on port ${udpPort}`);
    } catch (err) {
      listener.udp = { on: false, port: udpPort, error: err.message };
      log.warn(`syslog UDP listener: ${err.message}`);
    }
  }
}

function stop() {
  clearInterval(timer);
  tlsServer?.close();
  udpSocket?.close();
}

// ---- the Log sources tab ---------------------------------------------------------------
async function overview() {
  const { list } = await loadSources(true);
  return {
    listener: { ...listener, tls: listener.tls, udp: listener.udp, configured: Boolean(config.soc.syslog.tlsPort || config.soc.syslog.udpPort) },
    sources: list.map((s) => ({ id: String(s._id), name: s.name, address: s.address, siteId: s.siteId || null, createdBy: s.createdBy, createdAt: s.createdAt, ...(stats.get(String(s._id)) || { received: 0, kept: 0, dropped: 0, lastAt: null }) })),
  };
}

async function add({ name, address, siteId }, by) {
  const n = String(name || '').trim().slice(0, 60);
  if (!n) throw httpError(400, 'Give the log source a name (e.g. "Office firewall").');
  const p = ipSafety.parse(address);
  if (!p) throw httpError(400, 'Address: the IP (or range, e.g. 203.0.113.0/28) the logs come from.');
  if (p.prefix < (p.family === 4 ? 16 : 48)) throw httpError(400, 'That range is too wide for a log source.');
  const sid = siteId && ObjectId.isValid(String(siteId)) ? String(siteId) : null;
  if (await col().findOne({ address: p.text })) throw httpError(409, 'That address is already a log source.');
  const doc = { name: n, address: p.text, siteId: sid, createdBy: by, createdAt: new Date() };
  const r = await col().insertOne(doc);
  await loadSources(true);
  return { id: String(r.insertedId), name: n, auditNote: `log source ${p.text}` };
}

async function remove(id) {
  if (!ObjectId.isValid(String(id))) throw httpError(404, 'No such log source.');
  const r = await col().findOneAndDelete({ _id: new ObjectId(String(id)) });
  if (!r) throw httpError(404, 'No such log source.');
  await loadSources(true);
  return { name: r.name, auditNote: `removed log source ${r.address}` };
}

module.exports = { start, stop, overview, add, remove, handle, framer, flush };
