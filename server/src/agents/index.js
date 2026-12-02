/**
 * =============================================================================
 * agents/index.js — Behemoth's side of the Behemoth agent
 * =============================================================================
 * An AGENT runs on another server (agent/), calls OUT to Behemoth and signs
 * every request with its own Ed25519 key. Here:
 *
 *   enrolment     createToken() — one-time token (1 h, stored hashed) + the
 *                 install command (with a certificate PIN when Behemoth's own
 *                 certificate is self-signed); enroll() — the agent proves it
 *                 holds its key (the enrol request is signed with it) and
 *                 Behemoth stores the PUBLIC key.
 *   verifyRequest every agent request: known + not removed, signature valid,
 *                 clock within 2 min, nonce never seen (no replays).
 *   commands      send(agentId, type, args) → queued, handed to the agent's
 *                 long poll (poll()), resolved by its result(). Behemoth can
 *                 only ASK — the agent decides with its allow-list + code
 *                 (agent/lib/allow.js).
 *   poll()        the agent's heartbeat: version, stats, allow-list
 *                 (ids + fingerprints), firewall backend → stored on the agent.
 *   ingest()      log lines → the SOC (same normalisers as local logs,
 *                 tagged with the agent's name + site).
 *   runLog()      a deploy's log lines → its opsRuns record (History).
 *
 * Agents live in the `agents` collection; removing one makes its next
 * request fail with 401 REVOKED (it stops by itself).
 * =============================================================================
 */

const crypto = require('node:crypto');
const tls = require('node:tls');
const { ObjectId } = require('mongodb');
const db = require('../config/db');
const config = require('../config/env');
const log = require('../utils/logger')('agents');

const PROTOCOL = 'behemoth-agent-v1';
const ONLINE_MS = 75_000; // a poll at least every ~25 s
const POLL_HOLD_MS = 25_000;
const TOKEN_TTL_MS = 60 * 60_000;

const agentsCol = () => db.getClient().db().collection('agents');
const tokensCol = () => db.getClient().db().collection('agentTokens');
const httpError = (status, message, code) => Object.assign(new Error(message), { status, code });
const sha256 = (x) => crypto.createHash('sha256').update(x).digest('hex');

let indexed = false;
async function ensureIndexes() {
  if (indexed) return;
  await tokensCol().createIndex({ expiresAt: 1 }, { expireAfterSeconds: 0 });
  indexed = true;
}

// -----------------------------------------------------------------------------
// The request signature (MUST match agent/lib/http.js canonical())
// -----------------------------------------------------------------------------
const canonical = ({ method, path, agentId, time, nonce, body }) => [PROTOCOL, method.toUpperCase(), path, agentId, String(time), nonce, sha256(body || '')].join('\n');

const seenNonces = new Map(); // nonce → expiry
function nonceFresh(nonce) {
  const now = Date.now();
  if (seenNonces.size > 50_000) for (const [n, exp] of seenNonces) if (exp < now) seenNonces.delete(n);
  if (seenNonces.has(nonce)) return false;
  seenNonces.set(nonce, now + 5 * 60_000);
  return true;
}

const keyCache = new Map(); // publicKey base64 → KeyObject
function keyOf(b64) {
  let k = keyCache.get(b64);
  if (!k) {
    k = crypto.createPublicKey({ key: Buffer.from(b64, 'base64'), format: 'der', type: 'spki' });
    if (k.asymmetricKeyType !== 'ed25519') throw httpError(400, 'The agent key must be Ed25519.');
    keyCache.set(b64, k);
  }
  return k;
}

/** Signature + clock + nonce, against `publicKey` (base64 SPKI). Throws 401. */
function checkSignature(req, raw, publicKey) {
  const time = Number(req.get('x-agent-time'));
  const nonce = String(req.get('x-agent-nonce') || '');
  const sig = Buffer.from(String(req.get('x-agent-signature') || ''), 'base64');
  if (!Number.isFinite(time) || Math.abs(Date.now() - time) > 120_000) throw httpError(401, "The agent's clock is more than 2 minutes off (or the request is old).", 'CLOCK');
  if (!/^[0-9a-f]{32}$/.test(nonce) || sig.length !== 64) throw httpError(401, 'Unsigned request.', 'UNSIGNED');
  const msg = canonical({ method: req.method, path: req.originalUrl, agentId: String(req.get('x-agent-id') || ''), time, nonce, body: raw });
  let good = false;
  try {
    good = crypto.verify(null, Buffer.from(msg), keyOf(publicKey), sig);
  } catch {
    good = false;
  }
  if (!good) throw httpError(401, 'Bad signature.', 'BAD_SIGNATURE');
  if (!nonceFresh(nonce)) throw httpError(401, 'Replayed request.', 'REPLAY');
}

/** Every signed request (except enrolment) → the agent document. */
async function verifyRequest(req, raw) {
  const id = String(req.get('x-agent-id') || '');
  if (!ObjectId.isValid(id)) throw httpError(401, 'Unknown agent.', 'REVOKED');
  const agent = await agentsCol().findOne({ _id: new ObjectId(id) });
  if (!agent) throw httpError(401, 'This agent was removed in Behemoth.', 'REVOKED');
  checkSignature(req, raw, agent.publicKey);
  return agent;
}

// -----------------------------------------------------------------------------
// Enrolment
// -----------------------------------------------------------------------------
let pinCache = null; // { at, origin, pin }

/**
 * Does Behemoth's public address have a certificate the world trusts? If not
 * (self-signed IP installs) → the SHA-256 of its key, for the install command.
 */
function certPin(origin) {
  if (pinCache && pinCache.origin === origin && Date.now() - pinCache.at < 10 * 60_000) return Promise.resolve(pinCache.pin);
  const u = new URL(origin);
  const port = Number(u.port) || 443;
  const servername = require('node:net').isIP(u.hostname) ? undefined : u.hostname;
  return new Promise((resolve, reject) => {
    const sock = tls.connect({ host: u.hostname, port, servername, rejectUnauthorized: false, timeout: 8000 }, () => {
      const cert = sock.getPeerCertificate(true);
      const trusted = sock.authorized;
      sock.end();
      if (trusted) return resolve(null);
      if (!cert?.raw) return reject(httpError(502, 'Behemoth sent no certificate on its own address.'));
      const spki = new crypto.X509Certificate(cert.raw).publicKey.export({ type: 'spki', format: 'der' });
      return resolve(crypto.createHash('sha256').update(spki).digest('base64'));
    });
    sock.on('timeout', () => sock.destroy(httpError(504, `Behemoth can't reach its own address ${origin} to read its certificate.`)));
    sock.on('error', (err) => reject(err.status ? err : httpError(502, `Behemoth can't reach its own address ${origin}: ${err.code || err.message}`)));
  }).then((pin) => {
    pinCache = { at: Date.now(), origin, pin };
    return pin;
  });
}

/** A one-time enrolment token + the command to paste on the other server. */
async function createToken(by, { name } = {}) {
  await ensureIndexes();
  const origin = config.origins[0];
  if (!origin || !origin.startsWith('https://')) throw httpError(409, 'BEHEMOTH_ORIGIN must be Behemoth\'s https:// address for agents to reach it.', 'NO_ORIGIN');
  const pin = await certPin(origin);
  const token = crypto.randomBytes(24).toString('base64url');
  const expiresAt = new Date(Date.now() + TOKEN_TTL_MS);
  const cleanName = String(name || '').trim().slice(0, 60);
  await tokensCol().insertOne({ _id: sha256(token), createdBy: by, createdAt: new Date(), expiresAt, name: cleanName || null });
  const q = (s) => `'${String(s).replace(/'/g, "'\\''")}'`;
  const curl = pin ? `curl -fsSL -k --pinnedpubkey sha256//${pin} ${origin}/agent/install.sh` : `curl -fsSL ${origin}/agent/install.sh`;
  const rest = `--url ${origin} --token ${token}${pin ? ` --pin ${pin}` : ''}${cleanName ? ` --name ${q(cleanName)}` : ''}`;
  const nodeCommand = `${curl} | sudo bash -s -- ${rest}`;
  // The Go agent (one binary, Linux + macOS) when this Behemoth carries its
  // builds (agent-go/dist — the release tarball / Docker image do); the Node
  // agent stays available for one version. The token works for either.
  const goBuilt = ['linux-amd64', 'linux-arm64', 'darwin-amd64', 'darwin-arm64'].some((t) => require('node:fs').existsSync(require('node:path').join(config.installRoot, 'agent-go', 'dist', t, 'behemoth-agent')));
  const goCommand = goBuilt ? `${curl.replace('/agent/install.sh', '/agent/install-go.sh')} | sudo bash -s -- ${rest}` : null;
  return { command: goCommand || nodeCommand, flavor: goCommand ? 'go' : 'node', nodeCommand, goCommand, expiresAt, pinned: Boolean(pin), origin };
}

const enrollTries = new Map(); // ip → [times]
async function enroll(req, raw) {
  const ip = req.ip;
  const now = Date.now();
  const tries = (enrollTries.get(ip) || []).filter((t) => t > now - 60 * 60_000);
  if (tries.length >= 20) throw httpError(429, 'Too many enrolment attempts — try again later.');
  enrollTries.set(ip, [...tries, now]);
  let b;
  try {
    b = JSON.parse(raw || '{}');
  } catch {
    throw httpError(400, 'Bad JSON.');
  }
  const publicKey = String(b.publicKey || '');
  try {
    keyOf(publicKey);
  } catch {
    throw httpError(400, 'Bad agent key.');
  }
  // Proof the agent holds the key it registers.
  checkSignature(req, raw, publicKey);
  await ensureIndexes();
  const tok = await tokensCol().findOneAndDelete({ _id: sha256(String(b.token || '')), expiresAt: { $gt: new Date() } });
  if (!tok) throw httpError(401, 'That enrolment token is wrong, used or expired — make a new one in Behemoth (Sites → Agents).', 'BAD_TOKEN');
  const name = String(tok.name || b.name || b.hostname || 'server').trim().slice(0, 60);
  const doc = {
    name,
    hostname: String(b.hostname || '').slice(0, 100),
    os: String(b.os || '').slice(0, 100),
    version: String(b.version || '').slice(0, 20),
    publicKey,
    enrolledAt: new Date(),
    enrolledBy: tok.createdBy,
    enrolledFrom: ip,
    lastSeen: null,
    allow: [],
  };
  const { insertedId } = await agentsCol().insertOne(doc);
  log.info(`agent "${name}" enrolled from ${ip} (token by ${tok.createdBy})`);
  require('../utils/audit').event('console.agent.enrolled', req, { srcuser: tok.createdBy, target: name, message: `from ${ip}` });
  return { agentId: String(insertedId), name };
}

// -----------------------------------------------------------------------------
// Commands (Behemoth → agent) over the long poll
// -----------------------------------------------------------------------------
const queues = new Map(); // agentId → [cmd]
const waiters = new Map(); // agentId → wake()
const pending = new Map(); // cmdId → { agentId, resolve, reject, timer }

const online = (a) => Boolean(a?.lastSeen && Date.now() - new Date(a.lastSeen).getTime() < ONLINE_MS);

/**
 * Ask an agent to do something → its answer (or throws its refusal / 503
 * offline / 504 no answer). `by` is shown in the agent's own log.
 */
async function send(agentId, type, args = {}, { by = '?', timeoutMs = 30_000 } = {}) {
  const id = String(agentId);
  const a = ObjectId.isValid(id) ? await agentsCol().findOne({ _id: new ObjectId(id) }, { projection: { name: 1, lastSeen: 1 } }) : null;
  if (!a) throw httpError(404, 'No such agent.');
  if (!online(a)) throw httpError(503, `The agent on "${a.name}" is offline (last seen ${a.lastSeen ? new Date(a.lastSeen).toISOString() : 'never'}).`, 'AGENT_OFFLINE');
  const cmd = { id: crypto.randomUUID(), type, args, by };
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      pending.delete(cmd.id);
      const q = queues.get(id) || [];
      queues.set(id, q.filter((c) => c.id !== cmd.id));
      reject(httpError(504, `The agent on "${a.name}" didn't answer in time.`, 'AGENT_TIMEOUT'));
    }, timeoutMs);
    pending.set(cmd.id, { agentId: id, resolve, reject, timer });
    queues.set(id, [...(queues.get(id) || []), cmd]);
    waiters.get(id)?.();
  });
}

// The Agents app's sparklines: CPU / memory / disk % from the last ~60 polls
// (about half an hour). In memory only — it refills after a restart.
const history = new Map(); // agentId → [{ t, cpu, mem, disk }]
const HISTORY_MAX = 60;
const pctOf = (x) => (x && x.total > 0 ? Math.round((x.used / x.total) * 1000) / 10 : null);
function remember(id, stats) {
  if (!stats || typeof stats !== 'object') return;
  const h = history.get(id) || [];
  h.push({ t: Date.now(), cpu: Number.isFinite(stats.cpuPct) ? stats.cpuPct : null, mem: pctOf(stats.mem), disk: pctOf(stats.disk) });
  if (h.length > HISTORY_MAX) h.splice(0, h.length - HISTORY_MAX);
  history.set(id, h);
}

/** The agent's long poll: heartbeat in, commands out. */
async function poll(agent, body, ip) {
  const id = String(agent._id);
  remember(id, body?.stats);
  const allow = (Array.isArray(body?.allow) ? body.allow : []).slice(0, 500).map((e) => ({ id: String(e.id), kind: String(e.kind), name: String(e.name || '').slice(0, 120), hash: String(e.hash || ''), approvedBy: String(e.approvedBy || '').slice(0, 100), approvedAt: e.approvedAt || null }));
  const version = String(body?.version || '').slice(0, 20);
  // The agent's last self-update (agent/lib/update.js): updated / rolled-back.
  const u = body?.update && typeof body.update === 'object' ? body.update : null;
  const lastUpdate = u ? { status: String(u.status || '').slice(0, 20), from: String(u.from || '').slice(0, 20), to: String(u.to || '').slice(0, 20), at: String(u.at || '').slice(0, 40), reason: String(u.reason || '').slice(0, 200) } : null;
  await agentsCol().updateOne(
    { _id: agent._id },
    {
      $set: {
        lastSeen: new Date(),
        lastIp: ip,
        version,
        // Which agent: the Node one (no flavor sent) or the Go one + its platform.
        flavor: body?.flavor === 'go' ? 'go' : 'node',
        platform: /^(linux|darwin)-(amd64|arm64)$/.test(String(body?.platform || '')) ? body.platform : null,
        stats: body?.stats || null,
        allow,
        firewall: String(body?.firewall || '').slice(0, 20),
        lastUpdate,
      },
    },
  );
  const take = () => {
    const q = queues.get(id) || [];
    queues.set(id, []);
    return q;
  };
  // A different version (or agent) than last time = it just (re)started
  // after an update or a switch to the Go agent: answer at once — its first good poll is what confirms the update
  // before the 60 s rollback watchdog fires.
  const flavor = body?.flavor === 'go' ? 'go' : 'node';
  const restarted = (agent.version && agent.version !== version) || (agent.flavor && agent.flavor !== flavor); // updated / switched agent
  if ((queues.get(id) || []).length || restarted) return { commands: take(), name: agent.name };
  // Hold it until there's something to do (or 25 s). One waiter per agent.
  waiters.get(id)?.();
  await new Promise((resolve) => {
    const t = setTimeout(done, POLL_HOLD_MS);
    function done() {
      clearTimeout(t);
      if (waiters.get(id) === done) waiters.delete(id);
      resolve();
    }
    waiters.set(id, done);
  });
  return { commands: take(), name: agent.name };
}

/** The agent's answer to one command. */
function result(agent, body) {
  const p = pending.get(String(body?.id || ''));
  if (!p || p.agentId !== String(agent._id)) return { ok: true }; // late / unknown
  pending.delete(body.id);
  clearTimeout(p.timer);
  if (body.ok) p.resolve(body.data);
  else {
    const err = httpError(Number(body.error?.status) >= 400 ? Number(body.error.status) : 500, String(body.error?.message || 'The agent refused.'), body.error?.code || undefined);
    // A Docker create / compose up that needs the agent's code: why (agent-go/docker.go).
    if (Array.isArray(body.error?.risky)) err.risky = body.error.risky.slice(0, 50).map((x) => String(x).slice(0, 300));
    p.reject(err);
  }
  return { ok: true };
}

/** A deploy's log lines → its run record (the run was created with this agent's id). */
async function runLog(agent, b) {
  if (!ObjectId.isValid(String(b?.runId || ''))) return { ok: true };
  // A Backups run on this agent's server (Phase 18b) — its own collection.
  if (await require('../backups').agentRunLog(agent, b)) return { ok: true };
  const lines = (Array.isArray(b.lines) ? b.lines : []).slice(0, 5000).map((l) => String(l).slice(0, 4000));
  const set = {};
  if (b.done) {
    set.status = b.status === 'success' ? 'success' : 'failed';
    // Notifications (notify/): a deploy on another server finished.
    const run = await db.getClient().db().collection('opsRuns').findOne({ _id: new ObjectId(String(b.runId)), agentId: String(agent._id), status: 'running' }, { projection: { kind: 1, job: 1, by: 1 } });
    if (run) require('../soc/bus').publish('ops.run.done', { runId: String(run._id), kind: run.kind, job: run.job || run.kind, status: set.status, by: run.by });
    set.finishedAt = new Date();
    set.exitCode = Number.isFinite(b.exitCode) ? b.exitCode : null;
  }
  await db
    .getClient()
    .db()
    .collection('opsRuns')
    .updateOne({ _id: new ObjectId(String(b.runId)), agentId: String(agent._id), status: 'running' }, { ...(lines.length ? { $push: { lines: { $each: lines, $slice: -1000 } } } : {}), ...(Object.keys(set).length ? { $set: set } : {}) });
  return { ok: true };
}

// -----------------------------------------------------------------------------
// Logs → the SOC
// -----------------------------------------------------------------------------
async function ingest(agent, body) {
  const normalize = require('../soc/normalize');
  const engine = require('../soc/engine');
  const batches = (Array.isArray(body?.batches) ? body.batches : []).slice(0, 50);
  let kept = 0;
  let shipped = 0;
  for (const b of batches) {
    const lines = (Array.isArray(b.lines) ? b.lines : []).slice(0, 20_000);
    const tag = (ev) => {
      if (!ev) return null;
      ev.fields = { ...(ev.fields || {}), host: agent.name, agentId: String(agent._id), ...(b.siteId ? { siteId: String(b.siteId) } : {}) };
      return ev;
    };
    let evs = [];
    if (b.format === 'nginx') evs = lines.map((l) => tag(normalize.fromNginx(String(l.text)).event));
    else if (b.format === 'ssh') evs = lines.map((l) => tag(normalize.fromSsh(String(l.text), Number(l.t) || Date.now())));
    else if (b.format === 'json-ecs')
      evs = lines.map((l) => {
        try {
          return tag(normalize.fromJson(JSON.parse(String(l.text)), 'app'));
        } catch {
          return null;
        }
      });
    else if (b.format === 'ufw') {
      const byIp = new Map();
      for (const l of lines) {
        const p = normalize.parseUfw(String(l.text));
        if (!p) continue;
        const a = byIp.get(p.ip) || { count: 0, ports: new Set(), last: 0 };
        a.count += 1;
        if (p.port) a.ports.add(p.port);
        a.last = Math.max(a.last, Number(l.t) || Date.now());
        byIp.set(p.ip, a);
      }
      evs = [...byIp].map(([ip, a]) =>
        tag(normalize.make({ t: new Date(a.last), source: 'ufw', type: 'ufw.blocked', severity: 'info', srcip: ip, message: `Firewall on ${agent.name} dropped ${a.count} packet${a.count === 1 ? '' : 's'}`, fields: { count: a.count, ports: [...a.ports].slice(0, 50) } })),
      );
    }
    evs = evs.filter(Boolean).sort((x, y) => x.t - y.t);
    if (evs.length) await engine.ingest(evs, { backfill: Boolean(b.backfill) });
    kept += evs.length;
    shipped += lines.length;
  }
  // Lines shipped per day (the Agents app), the last 7 days kept.
  if (shipped) {
    const day = new Date().toISOString().slice(0, 10);
    const cutoff = new Date(Date.now() - 7 * 86_400_000).toISOString().slice(0, 10);
    const old = Object.keys(agent.shipped || {}).filter((d) => d < cutoff);
    await agentsCol().updateOne({ _id: agent._id }, { $inc: { [`shipped.${day}`]: shipped }, ...(old.length ? { $unset: Object.fromEntries(old.map((d) => [`shipped.${d}`, ''])) } : {}) });
  }
  return { ok: true, kept };
}

// -----------------------------------------------------------------------------
// For the admin API / other apps
// -----------------------------------------------------------------------------
function publicAgent(a) {
  return {
    id: String(a._id),
    name: a.name,
    hostname: a.hostname,
    os: a.os,
    version: a.version,
    enrolledAt: a.enrolledAt,
    enrolledBy: a.enrolledBy,
    lastSeen: a.lastSeen,
    lastIp: a.lastIp || null,
    online: online(a),
    stats: a.stats || null,
    firewall: a.firewall || null,
    allow: a.allow || [],
    lastUpdate: a.lastUpdate || null,
    flavor: a.flavor || 'node',
    platform: a.platform || null,
    history: history.get(String(a._id)) || [],
    // { 'YYYY-MM-DD': lines } — the last 7 days of shipped log lines.
    shipped: a.shipped || {},
  };
}

async function list() {
  return (await agentsCol().find({}).sort({ name: 1 }).toArray()).map(publicAgent);
}

async function get(id) {
  if (!ObjectId.isValid(String(id))) return null;
  const a = await agentsCol().findOne({ _id: new ObjectId(String(id)) });
  return a ? publicAgent(a) : null;
}

async function rename(id, name) {
  const n = String(name || '').trim().slice(0, 60);
  if (!n) throw httpError(400, 'Give the server a name.');
  const r = await agentsCol().findOneAndUpdate({ _id: new ObjectId(String(id)) }, { $set: { name: n } }, { returnDocument: 'after' });
  if (!r) throw httpError(404, 'No such agent.');
  return publicAgent(r);
}

/** Remove (revoke): its next request gets 401 REVOKED. Sites using it are refused. */
async function remove(id) {
  if (!ObjectId.isValid(String(id))) throw httpError(404, 'No such agent.');
  const used = await db.getClient().db().collection('sites').countDocuments({ agentId: String(id) });
  if (used) throw httpError(409, `${used} site${used === 1 ? ' uses' : 's use'} this agent — move or delete ${used === 1 ? 'it' : 'them'} first.`, 'IN_USE');
  const a = await agentsCol().findOneAndDelete({ _id: new ObjectId(String(id)) });
  if (!a) throw httpError(404, 'No such agent.');
  waiters.get(String(id))?.();
  return { name: a.name };
}

/** The approval status of an entry Behemoth would send: approved | changed | not_approved. */
function approvalOf(agent, id, hash) {
  const e = (agent?.allow || []).find((x) => x.id === id);
  if (!e) return { status: 'not_approved' };
  return { status: e.hash === hash ? 'approved' : 'changed', approvedBy: e.approvedBy, approvedAt: e.approvedAt };
}

module.exports = { verifyRequest, enroll, createToken, send, poll, result, runLog, ingest, list, get, rename, remove, online, approvalOf, canonical };
