/**
 * =============================================================================
 * ai/hermes.js — Hermes Agent as a Vessels app (Phase 20d)
 * =============================================================================
 * Hermes Agent (Nous Research, MIT) is an AI AGENT like OpenClaw: it chats,
 * runs commands and tools, keeps memories and skills, runs scheduled tasks
 * and answers on messaging platforms. Behemoth runs it as ONE Vessels
 * container from the official image (checked online 2026-12-01: v0.23.2,
 * the newest stable release ≥ 2 weeks old, by digest) and is the only way in.
 *
 * THE CONTAINER (bhm-hermes), on THIS server only:
 *   - its state in its own named volume (bhm-hermes → /opt/data); never a
 *     host folder, never Docker's socket, never the host network (Hermes's
 *     own compose file uses the host network — Behemoth doesn't);
 *   - two ports, published on 127.0.0.1 ONLY: its dashboard (9119) and its
 *     OpenAI-compatible API (8642);
 *   - on the AI network (bhm-ai) with the local engines;
 *   - no-new-privileges. It STARTS as root — its supervisor (s6-overlay)
 *     sets the data folder up — and runs every service as its own user
 *     (hermes); that's the image's design, inside the container;
 *   - creating it NEEDS THE SERVER CODE: a Hermes image is risky by itself
 *     in both rule sets (docker-helper/rules.js, agent-go, parity-tested).
 *
 * SIGN-IN (checked on the real image, 2026-12-01):
 *   - the DASHBOARD runs "gated" (it listens beyond loopback in the
 *     container), with Hermes's own "deployment session token" provider:
 *     HERMES_DASHBOARD_SESSION_TOKEN = 32 random bytes (hex), SEALED in
 *     MongoDB. No login page, no cookies: every request needs the token.
 *     Behemoth's proxy (ai/hermesProxy.js) adds it as a bearer for a
 *     signed-in ADMIN; the browser never sees it (WebSockets use one-time
 *     tickets Hermes's UI fetches through the proxy). Nothing else on the
 *     server knows it — a program reaching 127.0.0.1:9119 gets 401;
 *   - the API (for AI Chat): API_SERVER_KEY, another sealed secret.
 *
 * ITS MODEL: Hermes has none at first. Behemoth can point it at a LOCAL
 * ENGINE (POST /api/model/set on its dashboard API: provider "custom", the
 * engine by name on bhm-ai). Hermes needs a context window of ≥ 64K tokens,
 * so only an engine made with a context size of 64K+ is offered (Engines →
 * Add engine → context). Or set any provider (keys) in Hermes's own UI.
 * Its telemetry ("Share with Nous") is off unless someone says yes in its UI.
 *
 * NOT on an agent's server (WebSockets don't go through the agents yet).
 *
 * behemothSettings { _id: 'hermes', port, apiPort, token (sealed),
 *   apiKey (sealed), origins, model: { engineId, model, state, error? }?,
 *   createdBy, createdAt }
 * =============================================================================
 */

const crypto = require('node:crypto');
const config = require('../config/env');
const db = require('../config/db');
const secretBox = require('../utils/secretBox');
const vessels = require('../services/vessels');
const engines = require('./engines');

const httpError = (status, message, code) => Object.assign(new Error(message), { status, code });
const settings = () => db.getClient().db().collection('behemothSettings');

const IMAGE = 'nousresearch/hermes-agent:v0.23.2@sha256:d6746a084e9341baada483e3d6210444d3c1aeb7c130f0915150065fb2851459';
const NAME = 'bhm-hermes';
const VOLUME = 'bhm-hermes';
const DASH_PORT = 9119; // inside the container
const API_PORT = 8642;
const MIN_CTX = 64000; // Hermes refuses a model with a smaller window
const RISKY = 'runs Hermes Agent, an AI agent that runs tools';

const origins = () => require('./agentProxy').originsFor(config.hermes.publicPort);
const aiHost = () => process.env.BEHEMOTH_AI_HOST || '127.0.0.1'; // tests only
const ownPorts = () => [config.port, config.openclaw.port, config.hermes.port];

function specOf(st) {
  return {
    name: NAME,
    image: IMAGE,
    env: [
      'HERMES_DASHBOARD=1',
      `HERMES_DASHBOARD_SESSION_TOKEN=${st.token}`,
      'API_SERVER_HOST=0.0.0.0',
      `API_SERVER_KEY=${st.apiKey}`,
      'TZ=UTC',
    ],
    cmd: ['gateway', 'run'],
    ports: [
      { host: st.port, container: DASH_PORT, ip: '127.0.0.1' }, // never the internet
      { host: st.apiPort, container: API_PORT, ip: '127.0.0.1' },
    ],
    volumes: [{ source: VOLUME, target: '/opt/data' }],
    network: engines.AI_NETWORK,
    restart: 'unless-stopped',
    securityOpt: ['no-new-privileges:true'],
    labels: { 'org.behemoth.app': 'hermes' },
  };
}

function ensureLocal() {
  const why = vessels.unavailable();
  if (why) throw httpError(409, why, 'NO_DOCKER_HELPER');
}

const stored = () => settings().findOne({ _id: 'hermes' });

/** The secrets (for the proxy and AI Chat), or null when Hermes isn't set up. */
async function access() {
  const st = await stored();
  if (!st) return null;
  return { port: st.port, apiPort: st.apiPort, token: secretBox.open(st.token), apiKey: secretBox.open(st.apiKey) };
}

function port(v, fallback, what) {
  const p = Math.round(Number(v || fallback));
  if (!(p >= 1024 && p <= 65535)) throw httpError(400, `${what}: 1024 to 65535.`);
  if (ownPorts().includes(p)) throw httpError(400, `${what}: that port is Behemoth’s own.`);
  return p;
}

/** A local engine Hermes can use: on this server, on bhm-ai, a window of ≥ 64K. */
async function engineFor(engineId, model) {
  const e = await engines.get(engineId);
  const label = engines.KINDS[e.kind].label;
  if (e.on) throw httpError(400, 'Hermes can only use an engine on this server.');
  if (e.network !== engines.AI_NETWORK) throw httpError(409, `That ${label} engine was made before the AI network existed — remove it and add it again (its models stay).`);
  if (!(e.ctx >= MIN_CTX)) throw httpError(409, `Hermes needs a context window of 64K tokens or more — add the ${label} engine again with a context size of 65536 (Engines → Add engine).`, 'CONTEXT_TOO_SMALL');
  if (!/^[A-Za-z0-9][\w.:/-]{0,120}$/.test(String(model || ''))) throw httpError(400, 'Pick a model.');
  return { e, baseUrl: `http://${e.name}:${engines.KINDS[e.kind].port}/v1` };
}

/** A call to Hermes's dashboard API, as Behemoth (its token). */
async function dashboard(a, method, path, body, timeoutMs = 20_000) {
  const res = await fetch(`http://${aiHost()}:${a.port}${path}`, {
    method,
    headers: { Authorization: `Bearer ${a.token}`, ...(body ? { 'Content-Type': 'application/json', Origin: `http://127.0.0.1:${a.port}` } : {}) },
    body: body ? JSON.stringify(body) : undefined,
    signal: AbortSignal.timeout(timeoutMs),
    redirect: 'manual',
  });
  const text = await res.text();
  let parsed = text;
  try {
    parsed = JSON.parse(text);
  } catch {
    /* text */
  }
  return { status: res.status, body: parsed };
}

/** Is it up and does it know Behemoth (its token)? */
async function ping(a) {
  const r = await dashboard(a, 'GET', '/api/sessions?limit=1', undefined, 5000);
  return r.status === 200;
}

/** Point Hermes at a local engine (its dashboard API). Waits up to `waitMs` for it to answer. */
async function setModel(engineId, model, { waitMs = 0 } = {}) {
  const a = await access();
  if (!a) throw httpError(404, 'Hermes isn’t set up.');
  const { e, baseUrl } = await engineFor(engineId, model);
  const until = Date.now() + waitMs;
  for (;;) {
    if (await ping(a).catch(() => false)) break;
    if (Date.now() > until) throw httpError(409, 'Hermes isn’t answering yet — try again in a minute.');
    await new Promise((r) => setTimeout(r, 3000));
  }
  const r = await dashboard(a, 'POST', '/api/model/set', { scope: 'main', provider: 'custom', model, base_url: baseUrl });
  if (r.status >= 400 || r.body?.ok === false) throw httpError(502, `Hermes refused the model: ${JSON.stringify(r.body).slice(0, 300)}`);
  await settings().updateOne({ _id: 'hermes' }, { $set: { model: { engineId: String(e._id), model, state: 'set', at: new Date() } } });
  return { ok: true, auditNote: `Hermes's model → ${engines.KINDS[e.kind].label} · ${model}` };
}

/**
 * Create Hermes. b = { port?, apiPort?, engineId?, model?, code } — the code is
 * the server code (the Docker helper asks for it: a Hermes image is risky).
 * With an engine: its model is set once Hermes answers (in the background).
 */
async function create(b, user) {
  ensureLocal();
  if (await stored()) throw httpError(409, 'Hermes is already set up — re-create it to change its settings.');
  const p = port(b.port, DASH_PORT, 'Dashboard port');
  const ap = port(b.apiPort, API_PORT, 'API port');
  if (p === ap) throw httpError(400, 'The dashboard and API ports must differ.');
  const o = origins();
  if (!o.length) throw httpError(409, 'BEHEMOTH_ORIGIN is empty — Hermes needs to know the browser’s address.');
  if (b.engineId) await engineFor(String(b.engineId), String(b.model || '')); // refused now, not after the 4 GB pull
  await vessels.helper('POST', `/networks/${engines.AI_NETWORK}`, { user, timeout: 30_000 });
  const st = { port: p, apiPort: ap, token: crypto.randomBytes(32).toString('hex'), apiKey: crypto.randomBytes(32).toString('hex') };
  // Pulls the image first (≈ 4.4 GB) — the helper refuses without the code (NEEDS_CODE + the reasons).
  await vessels.helper('POST', '/containers', { json: { spec: specOf(st), code: b.code || undefined }, user, timeout: 30 * 60_000 });
  const model = b.engineId ? { engineId: String(b.engineId), model: String(b.model), state: 'pending' } : null;
  await settings().insertOne({ _id: 'hermes', port: p, apiPort: ap, token: secretBox.seal(st.token), apiKey: secretBox.seal(st.apiKey), origins: o, model, createdBy: user, createdAt: new Date() });
  if (model) {
    // Hermes takes a minute to start: set its model when it answers.
    setModel(model.engineId, model.model, { waitMs: 10 * 60_000 }).catch((err) => settings().updateOne({ _id: 'hermes' }, { $set: { 'model.state': 'failed', 'model.error': String(err.message).slice(0, 300) } }));
  }
  return { ok: true, auditNote: `created Hermes Agent (127.0.0.1:${p} / API ${ap}${model ? `, model ${model.model}` : ''})` };
}

/** Re-create with new secrets (its volume — Hermes's settings, memories, sessions — stays). Needs the code. */
async function recreate(b, user) {
  ensureLocal();
  const old = await stored();
  if (!old) throw httpError(404, 'Hermes isn’t set up.');
  // Checked by the Docker helper when the NEW container is made — after the old
  // one is gone (same name, same ports): a wrong code leaves it "missing".
  if (!b.code) throw Object.assign(httpError(403, 'Re-creating Hermes needs the server code.', 'NEEDS_CODE'), { risky: [RISKY] });
  await vessels.helper('POST', `/networks/${engines.AI_NETWORK}`, { user, timeout: 30_000 });
  const st = { port: old.port, apiPort: old.apiPort, token: crypto.randomBytes(32).toString('hex'), apiKey: crypto.randomBytes(32).toString('hex') };
  await vessels.helper('DELETE', `/containers/${NAME}`, { user, timeout: 60_000 }).catch((err) => {
    if (err.status !== 404) throw err;
  });
  await vessels.helper('POST', '/containers', { json: { spec: specOf(st), code: b.code }, user, timeout: 30 * 60_000 });
  await settings().updateOne({ _id: 'hermes' }, { $set: { token: secretBox.seal(st.token), apiKey: secretBox.seal(st.apiKey), origins: origins(), recreatedBy: user, recreatedAt: new Date() } });
  return { ok: true, auditNote: 're-created Hermes Agent (new secrets; its volume kept)' };
}

/** Its state for the Agents tab. */
async function status(user) {
  const st = await stored();
  const unavailable = vessels.unavailable();
  const base = { image: IMAGE.split('@')[0], publicPort: config.hermes.publicPort, unavailable, minCtx: MIN_CTX };
  if (!st) return { ...base, set: false };
  let state = 'unknown';
  let detail = '';
  if (!unavailable) {
    try {
      const c = await vessels.containerState(NAME, user);
      state = c.running ? 'running' : c.status;
    } catch (err) {
      state = err.status === 404 ? 'missing' : 'unknown';
      detail = err.message;
    }
  }
  const a = await access();
  const answers = state === 'running' ? await ping(a).catch(() => false) : false;
  return { ...base, set: true, port: st.port, apiPort: st.apiPort, state, detail, answers, originsChanged: JSON.stringify(origins()) !== JSON.stringify(st.origins), model: st.model || null, createdBy: st.createdBy, createdAt: st.createdAt };
}

async function action(act, user) {
  if (!['start', 'stop', 'restart'].includes(act)) throw httpError(400, 'start, stop or restart.');
  ensureLocal();
  if (!(await stored())) throw httpError(404, 'Hermes isn’t set up.');
  await vessels.helper('POST', `/containers/${NAME}/${act}`, { user, timeout: 60_000 });
  return { ok: true, auditNote: `${act} Hermes Agent` };
}

/** Remove the container (its volume — Hermes's settings, memories, sessions — stays: bhm-hermes). */
async function remove(user) {
  ensureLocal();
  await vessels.helper('DELETE', `/containers/${NAME}`, { user, timeout: 60_000 }).catch((err) => {
    if (err.status !== 404) throw err;
  });
  await settings().deleteOne({ _id: 'hermes' });
  return { ok: true, auditNote: `removed Hermes Agent (its volume ${VOLUME} kept)` };
}

module.exports = { IMAGE, NAME, VOLUME, DASH_PORT, API_PORT, MIN_CTX, origins, specOf, access, create, recreate, status, action, remove, setModel };
