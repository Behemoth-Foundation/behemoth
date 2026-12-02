/**
 * =============================================================================
 * ai/openclaw.js — OpenClaw as a Vessels app (Phase 20, slice 3)
 * =============================================================================
 * OpenClaw is an AI AGENT: it runs commands, browses and sends messages on
 * its own. Behemoth runs it as ONE Vessels container from a pinned image
 * (checked online 2026-11-27: 2026.11.3, the newest release ≥ 2 weeks old,
 * by digest) and is the only way in.
 *
 * THE CONTAINER (bhm-openclaw), on THIS server only:
 *   - its state in its own named volume (bhm-openclaw → /home/node/.openclaw);
 *     never a host folder, never Docker's socket, never the host network;
 *   - its gateway (18789) published on 127.0.0.1 ONLY;
 *   - on the AI network (bhm-ai) with the local engines, so it reaches one
 *     by name (http://bhm-ai-llamacpp:8080/v1) without a host port;
 *   - no-new-privileges; runs as the image's own user (node, uid 1000);
 *   - creating it NEEDS THE SERVER CODE: the Docker helper's rules count an
 *     OpenClaw image as risky by itself (docker-helper/rules.js and the Go
 *     agent's, parity-tested).
 *
 * WHY NOT ON AN AGENT'S SERVER: its web UI lives on a WebSocket, and the
 * agents' ai.http forwards one request at a time. (Phase 21+.)
 *
 * SIGN-IN — OpenClaw's "trusted-proxy" mode, Behemoth being the proxy
 * (ai/openclawProxy.js):
 *   - OpenClaw trusts identity headers ONLY from the AI network's gateway
 *     address — where every connection from this server to a published port
 *     comes from (gateway.trustedProxies);
 *   - that would trust ANY program on this server, so the identity itself is
 *     a secret: "behemoth-<32 random bytes, hex>", sealed in MongoDB, the
 *     only name on OpenClaw's allowUsers. Behemoth sends it (x-behemoth-user)
 *     for a signed-in ADMIN; nothing else on the server knows it;
 *   - that identity gets operator.admin (identityScopes) and its browsers are
 *     paired automatically (deviceAutoApprove, default scopes — not admin).
 *
 * OPENCLAW'S SETTINGS: Behemoth OWNS the `gateway` section — written to
 * behemoth-gateway.json in the volume at every start, and openclaw.json's
 * `gateway` is `{ "$include": "./behemoth-gateway.json" }` (put back at every
 * start if something changed it; a config that isn't plain JSON stops the
 * start rather than run with unknown sign-in settings). Everything else
 * (models, channels, agents) is OpenClaw's, set in its own UI. Also:
 *   - the operator terminal is OFF (terminal.enabled: false);
 *   - the OpenAI-compatible /v1/chat/completions is ON — AI Chat talks to
 *     OpenClaw through it (ai/chat.js);
 *   - its browser origins: Behemoth's origins with OpenClaw's public port.
 * The start: the container's command writes these (node -e "$BHM_OPENCLAW_INIT"),
 * then hands over to the image's own entrypoint (which repairs the volume
 * after an update, then starts the gateway).
 *
 * The first start can also pick a LOCAL ENGINE as OpenClaw's model (a
 * models.providers entry written once, into a NEW openclaw.json only).
 *
 * behemothSettings { _id: 'openclaw', port, secret (sealed), gateway (the
 *   AI network's gateway address), origins: [...], seed: { engineId, model }?,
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

const IMAGE = 'ghcr.io/openclaw/openclaw:2026.11.3@sha256:e73f689d663567f0fe3c5a85c54beb3e102dc21f0814bf375e9039ee2d2df51b';
const NAME = 'bhm-openclaw';
const VOLUME = 'bhm-openclaw';
const GATEWAY_PORT = 18789; // inside the container
const STATE_DIR = '/home/node/.openclaw';
const USER_HEADER = 'x-behemoth-user';

/**
 * Runs in the container before the gateway (one line — an env value).
 * Writes Behemoth's gateway section; makes openclaw.json include it (a new
 * openclaw.json starts from BHM_OPENCLAW_SEED); refuses to go on if
 * openclaw.json isn't plain JSON.
 */
const INIT_SCRIPT = [
  "const fs=require('fs'),path=require('path')",
  `const d=${JSON.stringify(STATE_DIR)}`,
  'fs.mkdirSync(d,{recursive:true})',
  "fs.writeFileSync(path.join(d,'behemoth-gateway.json'),process.env.BHM_OPENCLAW_GATEWAY,{mode:0o600})",
  "const f=path.join(d,'openclaw.json')",
  'let c',
  "if(fs.existsSync(f)){try{c=JSON.parse(fs.readFileSync(f,'utf8'))}catch(e){console.error('[behemoth] openclaw.json is not plain JSON - not starting (fix or remove it)');process.exit(1)}}else{c=JSON.parse(process.env.BHM_OPENCLAW_SEED||'{}')}",
  "const want={$include:'./behemoth-gateway.json'}",
  "if(JSON.stringify(c.gateway)!==JSON.stringify(want)){c.gateway=want;fs.writeFileSync(f,JSON.stringify(c,null,2),{mode:0o600});console.log('[behemoth] gateway settings set')}",
].join(';');
const CMD = ['sh', '-c', 'node -e "$BHM_OPENCLAW_INIT" && exec node /app/docker-entrypoint.mjs node openclaw.mjs gateway --bind lan'];

/** OpenClaw's browser origins: each of Behemoth's origins on OpenClaw's public port. */
function origins() {
  return require('./agentProxy').originsFor(config.openclaw.publicPort);
}

const identityOf = (secret) => `behemoth-${secret}`;

/** The `gateway` section Behemoth owns (behemoth-gateway.json). */
function gatewaySettings({ secret, gateway, origins: o }) {
  const id = identityOf(secret);
  return {
    mode: 'local',
    bind: 'lan',
    port: GATEWAY_PORT,
    trustedProxies: [gateway],
    auth: {
      mode: 'trusted-proxy',
      identityScopes: { [id]: ['operator.admin'] },
      trustedProxy: {
        userHeader: USER_HEADER,
        requiredHeaders: ['x-forwarded-proto', 'x-forwarded-host'],
        allowUsers: [id],
        deviceAutoApprove: { enabled: true }, // default scopes (no operator.admin)
      },
    },
    controlUi: { allowedOrigins: o, communityInvite: false },
    terminal: { enabled: false },
    http: { endpoints: { chatCompletions: { enabled: true } } },
  };
}

/** A NEW openclaw.json: optionally a local engine as its model. */
async function seedFor(seed) {
  if (!seed?.engineId) return {};
  const e = await engines.get(seed.engineId);
  if (e.on) throw httpError(400, 'OpenClaw can only use an engine on this server.');
  if (e.network !== engines.AI_NETWORK) throw httpError(409, `That ${engines.KINDS[e.kind].label} engine was made before OpenClaw's network existed — remove it and add it again (its models stay), then pick it here.`);
  const model = String(seed.model || '');
  if (!/^[A-Za-z0-9][\w.:/-]{0,120}$/.test(model)) throw httpError(400, 'Pick a model.');
  const provider = `behemoth-${e.kind}`;
  return {
    models: {
      mode: 'merge',
      providers: {
        [provider]: {
          baseUrl: `http://${e.name}:${engines.KINDS[e.kind].port}/v1`, // by name, on bhm-ai
          apiKey: 'local', // the engines don't check one
          api: 'openai-completions',
          models: [{ id: model, name: `${engines.KINDS[e.kind].label} · ${model}`, reasoning: false, input: ['text'], cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextWindow: 32768, maxTokens: 4096 }],
        },
      },
    },
    agents: { defaults: { model: { primary: `${provider}/${model}` } } },
  };
}

function specOf(st, seedJson) {
  return {
    name: NAME,
    image: IMAGE,
    env: [
      `BHM_OPENCLAW_INIT=${INIT_SCRIPT}`,
      `BHM_OPENCLAW_GATEWAY=${JSON.stringify(gatewaySettings(st))}`,
      `BHM_OPENCLAW_SEED=${JSON.stringify(seedJson)}`,
      'OPENCLAW_DISABLE_BONJOUR=1',
      'TZ=UTC',
    ],
    cmd: CMD,
    ports: [{ host: st.port, container: GATEWAY_PORT, ip: '127.0.0.1' }], // never the internet
    volumes: [{ source: VOLUME, target: STATE_DIR }],
    network: engines.AI_NETWORK,
    restart: 'unless-stopped',
    securityOpt: ['no-new-privileges:true'],
    labels: { 'org.behemoth.app': 'openclaw' },
  };
}

function ensureLocal() {
  const why = vessels.unavailable();
  if (why) throw httpError(409, why, 'NO_DOCKER_HELPER');
}

async function stored() {
  return settings().findOne({ _id: 'openclaw' });
}

/** The secret identity (for the proxy and AI Chat), or null when OpenClaw isn't set up. */
async function access() {
  const st = await stored();
  if (!st) return null;
  return { port: st.port, identity: identityOf(secretBox.open(st.secret)) };
}

/**
 * Create OpenClaw. b = { port?, engineId?, model?, code } — the code is the
 * server code (the Docker helper asks for it: an OpenClaw image is risky).
 */
async function create(b, user) {
  ensureLocal();
  if (await stored()) throw httpError(409, 'OpenClaw is already set up — re-create it to change its settings.');
  const port = Math.round(Number(b.port || GATEWAY_PORT));
  if (!(port >= 1024 && port <= 65535)) throw httpError(400, 'Port: 1024 to 65535.');
  if (port === config.port || port === config.openclaw.port) throw httpError(400, 'That port is Behemoth’s own.');
  const o = origins();
  if (!o.length) throw httpError(409, 'BEHEMOTH_ORIGIN is empty — OpenClaw needs to know the browser’s address.');
  const seed = b.engineId ? { engineId: String(b.engineId), model: String(b.model || '') } : null;
  const seedJson = await seedFor(seed);
  const net = await vessels.helper('POST', `/networks/${engines.AI_NETWORK}`, { user, timeout: 30_000 });
  if (!net.gateway) throw httpError(502, `The network ${engines.AI_NETWORK} has no gateway address.`);
  const secret = crypto.randomBytes(32).toString('hex');
  const st = { port, secret, gateway: net.gateway, origins: o };
  // Pulls the image first (≈ 3 GB) — the helper refuses without the code (NEEDS_CODE + the reasons).
  await vessels.helper('POST', '/containers', { json: { spec: specOf(st, seedJson), code: b.code || undefined }, user, timeout: 30 * 60_000 });
  await settings().insertOne({ _id: 'openclaw', port, secret: secretBox.seal(secret), gateway: net.gateway, origins: o, seed, createdBy: user, createdAt: new Date() });
  return { ok: true, auditNote: `created OpenClaw (127.0.0.1:${port}${seed ? `, model ${seed.model}` : ''})` };
}

/**
 * Re-create the container with fresh settings (a new secret, Behemoth's
 * current origins, the network's gateway) — its volume, so all of
 * OpenClaw's own settings and conversations, stays. Needs the code again.
 */
async function recreate(b, user) {
  ensureLocal();
  const old = await stored();
  if (!old) throw httpError(404, 'OpenClaw isn’t set up.');
  const net = await vessels.helper('POST', `/networks/${engines.AI_NETWORK}`, { user, timeout: 30_000 });
  const secret = crypto.randomBytes(32).toString('hex');
  const st = { port: old.port, secret, gateway: net.gateway, origins: origins() };
  // The code is checked by the Docker helper when the NEW container is made —
  // after the old one is gone (same name, same port). A wrong code leaves
  // OpenClaw "missing"; re-create again with the right one (the volume stays).
  if (!b.code) throw Object.assign(httpError(403, 'Re-creating OpenClaw needs the server code.', 'NEEDS_CODE'), { risky: ['runs OpenClaw, an AI agent that runs tools'] });
  await vessels.helper('DELETE', `/containers/${NAME}`, { user, timeout: 60_000 }).catch((err) => {
    if (err.status !== 404) throw err;
  });
  await vessels.helper('POST', '/containers', { json: { spec: specOf(st, {}), code: b.code }, user, timeout: 30 * 60_000 });
  await settings().updateOne({ _id: 'openclaw' }, { $set: { secret: secretBox.seal(secret), gateway: net.gateway, origins: st.origins, recreatedBy: user, recreatedAt: new Date() } });
  return { ok: true, auditNote: 're-created OpenClaw (new sign-in secret; its volume kept)' };
}

/** Its state for the Vessels → Apps card. */
async function status(user) {
  const st = await stored();
  const unavailable = vessels.unavailable();
  const base = { image: IMAGE.split('@')[0], publicPort: config.openclaw.publicPort, unavailable };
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
  let answers = false;
  if (state === 'running') answers = await ping(st).catch(() => false);
  const now = origins();
  return { ...base, set: true, port: st.port, state, detail, answers, originsChanged: JSON.stringify(now) !== JSON.stringify(st.origins), seed: st.seed || null, createdBy: st.createdBy, createdAt: st.createdAt };
}

/** Is the gateway up (its /v1/models, as Behemoth)? */
async function ping(st) {
  const host = process.env.BEHEMOTH_AI_HOST || '127.0.0.1'; // tests only
  const r = await fetch(`http://${host}:${st.port}/v1/models`, { headers: proxyHeaders(identityOf(secretBox.open(st.secret)), { proto: 'http', host: 'behemoth.internal', client: null }), signal: AbortSignal.timeout(5000), redirect: 'manual' });
  return r.status < 400;
}

/**
 * The headers Behemoth adds for OpenClaw (the proxy and AI Chat). The
 * client address: OpenClaw refuses a LOOPBACK client behind a proxy, so a
 * loopback (or unknown) one is sent as 192.0.2.1 (TEST-NET-1, "documentation
 * only") — the real address is in Behemoth's audit log.
 */
function proxyHeaders(identity, { proto, host, client }) {
  const c = String(client || '').replace(/^::ffff:/, '');
  const loopback = !c || c === '::1' || /^127\./.test(c);
  return { [USER_HEADER]: identity, 'x-forwarded-for': loopback ? '192.0.2.1' : c, 'x-forwarded-proto': proto, 'x-forwarded-host': host };
}

async function action(act, user) {
  if (!['start', 'stop', 'restart'].includes(act)) throw httpError(400, 'start, stop or restart.');
  ensureLocal();
  if (!(await stored())) throw httpError(404, 'OpenClaw isn’t set up.');
  await vessels.helper('POST', `/containers/${NAME}/${act}`, { user, timeout: 60_000 });
  return { ok: true, auditNote: `${act} OpenClaw` };
}

/** Remove the container (its volume — OpenClaw's settings and history — stays: bhm-openclaw). */
async function remove(user) {
  ensureLocal();
  await vessels.helper('DELETE', `/containers/${NAME}`, { user, timeout: 60_000 }).catch((err) => {
    if (err.status !== 404) throw err;
  });
  await settings().deleteOne({ _id: 'openclaw' });
  return { ok: true, auditNote: `removed OpenClaw (its volume ${VOLUME} kept)` };
}

module.exports = { IMAGE, NAME, VOLUME, GATEWAY_PORT, USER_HEADER, INIT_SCRIPT, origins, gatewaySettings, specOf, access, create, recreate, status, action, remove, proxyHeaders };
