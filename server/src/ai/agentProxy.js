/**
 * =============================================================================
 * ai/agentProxy.js — an AI agent's web UI, through Behemoth, on its OWN origin
 * =============================================================================
 * OpenClaw's and Hermes Agent's UIs are third-party code. Served at
 * Behemoth's own address they would run with the admin's Behemoth session;
 * so each gets its own ORIGIN: Behemoth listens on one more loopback port
 * per agent (OpenClaw BEHEMOTH_OPENCLAW_PORT 5056, Hermes
 * BEHEMOTH_HERMES_PORT 5057), which nginx serves on a public port with
 * Behemoth's certificate (8444, 8445). A page there can't read Behemoth's API
 * (another origin: CORS) and can't change anything in it (Behemoth's Origin
 * check refuses that origin).
 *
 * EVERY request — pages, files, WebSockets — goes through the same chain:
 *   1. Behemoth's session (the same cookie: cookies don't care about the port;
 *      SameSite=strict still holds — same site) + Cloudflare Access when on
 *      + the idle timeout (middleware/auth.js requireAuth);
 *   2. an ADMIN only (the agents run tools);
 *   3. a change (POST…) or a WebSocket must come FROM that agent's origin
 *      (Origin header) — a page elsewhere can't drive it;
 *   4. Behemoth's session cookie is REMOVED before it goes on (the agent
 *      never sees it), and so are the identity / forwarding / credential
 *      headers a browser could send; the agent's module adds its own
 *      credential (OpenClaw: the secret trusted-proxy identity; Hermes: its
 *      session token as a bearer);
 *   5. → 127.0.0.1:<the agent's port>. A WebSocket is passed through as
 *      bytes after the same checks.
 * Refused → a small page (or JSON for fetch), audited (<audit>.denied);
 * opening the UI (a page load) is audited too (<audit>.opened).
 *
 * The WebSocket upgrade runs through the SAME express chain: an HTTP
 * response object is attached to the upgrade's socket, so a refusal is a
 * real HTTP answer and a pass hands the socket over (res.detachSocket).
 *
 * An agent = { label, auditPrefix, port, publicPort, origins(), access(),
 *   credentialHeaders(access, req), strip: RegExp (its own credential
 *   headers the browser may not send) }
 * =============================================================================
 */

const http = require('node:http');
const net = require('node:net');
const express = require('express');
const config = require('../config/env');
const audit = require('../utils/audit');
const { createSessionMiddleware } = require('../config/session');
const { requireAuth } = require('../middleware/auth');

// What a browser may NOT send on to any agent (Behemoth sets its own).
const STRIP = /^(x-behemoth-|x-forwarded-|x-real-ip$|forwarded$|cf-access-|cf-connecting-ip$|authorization$)/i;
const HOP = new Set(['connection', 'keep-alive', 'proxy-connection', 'transfer-encoding', 'te', 'trailer', 'upgrade', 'proxy-authorization']);

/** Behemoth's session cookie out of a Cookie header (others — the agent's own — stay). */
function withoutSession(cookie) {
  if (!cookie) return undefined;
  const kept = String(cookie)
    .split(';')
    .map((c) => c.trim())
    .filter((c) => c && c.split('=')[0].trim() !== config.session.cookieName);
  return kept.length ? kept.join('; ') : undefined;
}

/** The headers the agent gets: the browser's, cleaned, + the agent's credential. */
function forwardHeaders(agent, req, access, { upgrade = false } = {}) {
  const h = {};
  for (const [k, v] of Object.entries(req.headers)) {
    const n = k.toLowerCase();
    if (STRIP.test(n) || agent.strip?.test(n) || n === 'cookie') continue;
    if (!upgrade && HOP.has(n)) continue;
    h[n] = v;
  }
  const cookie = withoutSession(req.headers.cookie);
  if (cookie) h.cookie = cookie;
  return Object.assign(h, agent.credentialHeaders(access, req));
}

/** Each of Behemoth's origins on a public port (how a browser writes it). */
function originsFor(publicPort) {
  const out = new Set();
  for (const o of config.origins) {
    try {
      const u = new URL(o);
      u.port = String(publicPort);
      out.add(u.origin); // ":443" on https / ":80" on http disappear
    } catch {
      /* not a URL — skipped */
    }
  }
  return [...out];
}

const wantsHtml = (req) => !req.isUpgrade && /text\/html/.test(req.get('accept') || '');

function createApp(agent) {
  const refuse = (req, res, status, message, why) => {
    audit.event(`${agent.auditPrefix}.denied`, req, { message: why || message, severity: status === 401 ? 'low' : 'medium' });
    if (wantsHtml(req)) {
      res.status(status).type('html').set('Content-Security-Policy', "default-src 'none'; style-src 'unsafe-inline'");
      return res.send(`<!doctype html><meta charset="utf-8"><title>${agent.label} — Behemoth</title><body style="font:16px system-ui;margin:3rem;max-width:36rem"><h1 style="font-size:1.3rem">${agent.label}</h1><p>${message}</p><p style="color:#666">${agent.label} is reached through Behemoth: sign in to Behemoth as an admin in this browser, then open it from the AI app (AI agents tab).</p></body>`);
    }
    return res.status(status).json({ error: message });
  };
  const app = express();
  app.disable('x-powered-by');
  if (config.trustProxy > 0) app.set('trust proxy', config.trustProxy);
  app.use(createSessionMiddleware());
  app.use(require('../middleware/cfAccess').middleware);
  // 1. Signed in (requireAuth answers 401 itself — as JSON; a page gets ours).
  app.use((req, res, next) => {
    const json = res.json.bind(res);
    res.json = (body) => (res.statusCode === 401 && wantsHtml(req) ? refuse(req, res, 401, body?.error || 'Please sign in to Behemoth first.', 'not signed in') : json(body));
    return requireAuth(req, res, next);
  });
  // 2. Admins only.
  app.use((req, res, next) => (req.session.user.role === 'admin' ? next() : refuse(req, res, 403, `Only Behemoth admins can open ${agent.label}.`, 'not an admin')));
  // 3. Changes and WebSockets from the agent's own origin only.
  app.use((req, res, next) => {
    if (!req.isUpgrade && ['GET', 'HEAD', 'OPTIONS'].includes(req.method)) return next();
    const origin = req.get('origin');
    if (origin && agent.origins().includes(origin)) return next();
    return refuse(req, res, 403, 'Refused (wrong origin).', `origin "${String(origin || '(none)').slice(0, 100)}"`);
  });
  // 4 + 5. On to the agent.
  app.use(async (req, res) => {
    const a = await agent.access().catch(() => null);
    if (!a) return refuse(req, res, 404, `${agent.label} isn’t set up — add it in the AI app (AI agents tab).`, 'not set up');
    const host = process.env.BEHEMOTH_AI_HOST || '127.0.0.1'; // tests only
    if (req.isUpgrade) return upgrade(agent, req, res, host, a);
    if (req.method === 'GET' && wantsHtml(req) && !req.originalUrl.startsWith('/__')) audit.event(`${agent.auditPrefix}.opened`, req, { message: req.originalUrl.split('?')[0].slice(0, 200) });
    const up = http.request({ host, port: a.port, method: req.method, path: req.originalUrl, headers: forwardHeaders(agent, req, a) }, (r) => {
      // Header by header (not writeHead(status, headers)): Behemoth's own
      // session cookie is ADDED at writeHead (express-session) and must not be
      // replaced by the agent's Set-Cookie.
      for (const [n, v] of Object.entries(r.headers)) if (!HOP.has(n)) res.setHeader(n, v);
      res.writeHead(r.statusCode);
      r.pipe(res);
    });
    up.setTimeout(10 * 60_000, () => up.destroy(new Error('timeout')));
    up.on('error', (err) => {
      if (!res.headersSent) refuse(req, res, 502, `${agent.label} isn’t answering — is it running? (AI app → AI agents)`, `upstream: ${err.code || err.message}`);
      else res.destroy();
    });
    req.pipe(up);
    res.on('close', () => up.destroy());
  });
  return app;
}

/** A WebSocket: the upgrade request (cleaned) to the agent, then bytes both ways. */
function upgrade(agent, req, res, host, a) {
  const socket = req.socket;
  res.detachSocket(socket);
  const up = net.connect({ host, port: a.port }, () => {
    const headers = forwardHeaders(agent, req, a, { upgrade: true });
    const lines = [`${req.method} ${req.originalUrl} HTTP/1.1`];
    for (const [k, v] of Object.entries(headers)) for (const one of Array.isArray(v) ? v : [v]) lines.push(`${k}: ${String(one).replace(/[\r\n]/g, '')}`);
    up.write(`${lines.join('\r\n')}\r\n\r\n`);
    if (req.upgradeHead?.length) up.write(req.upgradeHead);
    up.pipe(socket);
    socket.pipe(up);
  });
  up.setNoDelay(true);
  up.on('error', () => socket.destroy());
  socket.on('error', () => up.destroy());
  socket.on('close', () => up.destroy());
  up.on('close', () => socket.destroy());
}

/** Start an agent's listener (server.js). → the http.Server */
function start(agent) {
  const log = require('../utils/logger')(agent.label.toLowerCase().replace(/\s+/g, '-'));
  const app = createApp(agent);
  const server = http.createServer(app);
  server.on('upgrade', (req, socket, head) => {
    // The same express chain, with a real HTTP response on the socket.
    req.isUpgrade = true;
    req.upgradeHead = head;
    const res = new http.ServerResponse(req);
    res.assignSocket(socket);
    res.shouldKeepAlive = false;
    res.on('finish', () => socket.end()); // a refusal: answered, then closed
    socket.on('error', () => socket.destroy());
    app(req, res);
  });
  server.on('clientError', (_err, socket) => socket.destroy());
  server.listen(agent.port, config.host, () => log.info(`${agent.label}'s address: http://${config.host}:${agent.port} (public port ${agent.publicPort})`));
  server.on('error', (err) => log.error(`${agent.label}'s listener failed: ${err.message}`));
  return server;
}

module.exports = { start, createApp, withoutSession, forwardHeaders, originsFor };
