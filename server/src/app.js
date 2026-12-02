/**
 * =============================================================================
 * app.js — The Behemoth Express app
 * =============================================================================
 * Order matters:
 *   helmet → JSON body → session → Origin check →
 *     /api/health          (no login — PM2 / deploy health check, says nothing secret)
 *     /api/auth/*          (sign-in; own rate limit)
 *     /api/*               requireAuth on everything else
 *   → the built client (SERVE_CLIENT=true in production) → errors
 * =============================================================================
 */

const path = require('node:path');
const express = require('express');
const helmet = require('helmet');
const config = require('./config/env');
const { createSessionMiddleware } = require('./config/session');
const originCheck = require('./middleware/originCheck');
const { requireAuth } = require('./middleware/auth');
const log = require('./utils/logger')('http');

/**
 * An app's router, loaded the first time a request reaches it (App Store
 * footprint rule): an app nobody opens — or that is switched off, which the
 * gate refuses before this — never loads its code. Errors while loading go
 * to Express like any other.
 */
function lazyRoute(modulePath) {
  let router = null;
  return (req, res, next) => {
    try {
      router ||= require(modulePath);
    } catch (err) {
      return next(err);
    }
    return router(req, res, next);
  };
}

function createApp() {
  const app = express();
  app.disable('x-powered-by');
  if (config.trustProxy > 0) app.set('trust proxy', config.trustProxy);

  app.use(
    helmet({
      contentSecurityPolicy: {
        directives: {
          defaultSrc: ["'self'"],
          // + exactly ONE inline script: the public status page's (fixed code,
          // pinned by its hash) — so Uptime → Status pages can preview the real page.
          scriptSrc: ["'self'", `'sha256-${require('./status/page').SCRIPT_HASH}'`],
          styleSrc: ["'self'", "'unsafe-inline'"], // React inline style props (window positions)
          imgSrc: ["'self'", 'data:', 'blob:'],
          connectSrc: ["'self'"],
          frameAncestors: ["'none'"],
          objectSrc: ["'none'"],
          baseUri: ["'self'"],
          formAction: ["'self'"],
        },
      },
      crossOriginEmbedderPolicy: false,
    }),
  );
  // Never cache API answers (they can contain server details).
  app.use('/api', (_req, res, next) => {
    res.set('Cache-Control', 'no-store');
    next();
  });
  // Behemoth agents (agent/) — signed requests, no cookies / Origin, raw
  // body: BEFORE the JSON parser, sessions and the origin check. The agent
  // installer + package are public downloads (routes/agentApi.js).
  {
    const agentApi = require('./routes/agentApi');
    app.use('/api/agent', agentApi.api);
    app.use('/agent', agentApi.files);
    // The SOC block list for apps / firewalls (token per site — agents/feed.js).
    app.use('/feed', require('./agents/feed').router);
  }
  app.use(express.json({ limit: '1mb' }));
  app.use(createSessionMiddleware());
  app.use(originCheck);

  app.get('/api/health', (_req, res) => res.json({ status: 'ok' }));
  // The client asks this on load: the setup wizard's server answers
  // { mode: 'setup' } (setup/setupServer.js); Behemoth itself never is one.
  app.get('/api/setup/info', (_req, res) => res.status(404).json({ error: 'Not in setup mode' }));
  // Everything below needs a valid Cloudflare Access token (when configured).
  app.use(require('./middleware/cfAccess').middleware);
  app.use('/api/auth', require('./routes/auth'));
  app.use('/api', requireAuth);
  // App Store: a switched-off app's routes answer 404 APP_DISABLED (services/apps.js).
  app.use('/api', require('./services/apps').gate);
  app.use('/api/apps', require('./routes/apps'));
  app.use('/api/notify', require('./routes/notify'));
  app.use('/api/system', require('./routes/system'));
  app.use('/api/env', lazyRoute('./routes/env'));
  app.use('/api/logs', lazyRoute('./routes/logs'));
  app.use('/api/files', lazyRoute('./routes/files'));
  app.use('/api/security', require('./routes/security'));
  app.use('/api/soc', require('./routes/soc'));
  app.use('/api/settings', require('./routes/settings'));
  app.use('/api/uptime', lazyRoute('./routes/uptime'));
  app.use('/api/vessels', lazyRoute('./routes/vessels'));
  app.use('/api/dbx', lazyRoute('./routes/dbx'));
  app.use('/api/changes', lazyRoute('./routes/changes'));
  app.use('/api/ops', lazyRoute('./routes/ops'));
  app.use('/api/search', require('./routes/search'));
  app.use('/api/vault', lazyRoute('./routes/vault'));
  app.use('/api/backups', lazyRoute('./routes/backups'));
  app.use('/api/updates', lazyRoute('./routes/updates'));
  app.use('/api/sites', require('./routes/sites'));
  app.use('/api/agents', require('./routes/agents'));
  app.use('/api/bhm', lazyRoute('./routes/bhm')); // custom apps (Phase 19)
  app.use('/api/ai', lazyRoute('./routes/ai')); // the AI app (Phase 20)
  app.use('/api', (_req, res) => res.status(404).json({ error: 'Not found' }));

  // Custom apps' files — SANDBOXED (bhm/index.js serve(): their own CSP, opaque
  // origin, no network). Not signed-in only: static code of installed apps, no
  // secrets, and the sandboxed page's own requests carry no cookies anyway.
  app.get('/bhm-apps/{*splat}', (req, res, next) => require('./bhm').serve(req, res).catch(next));
  // The custom-app SDK + UI kit (bhm/sdk/) — loaded BY the sandboxed apps (an
  // opaque origin, so cross-origin: allowed; nothing secret in them).
  for (const [url, file, type] of [['/bhm/sdk.js', 'bhm-sdk.js', 'text/javascript; charset=utf-8'], ['/bhm/ui.css', 'behemoth-ui.css', 'text/css; charset=utf-8']]) {
    app.get(url, (_req, res) => {
      res.set({ 'Content-Type': type, 'Access-Control-Allow-Origin': '*', 'Cross-Origin-Resource-Policy': 'cross-origin', 'X-Content-Type-Options': 'nosniff', 'Cache-Control': 'no-cache' });
      res.sendFile(path.join(__dirname, 'bhm', 'sdk', file));
    });
  }

  if (config.serveClient) {
    app.use(express.static(config.clientDist, { index: false, maxAge: '1y', immutable: true }));
    // Every other path → index.html (no-cache, so a new build is picked up at once).
    app.get('/{*splat}', (_req, res) => {
      res.set('Cache-Control', 'no-cache');
      res.sendFile(path.join(config.clientDist, 'index.html'));
    });
  }

  // eslint-disable-next-line no-unused-vars
  app.use((err, req, res, _next) => {
    if (err.type === 'entity.parse.failed') return res.status(400).json({ error: 'Invalid JSON.' });
    log.error(`${req.method} ${req.originalUrl.split('?')[0]} failed: ${err.stack || err.message}`);
    return res.status(500).json({ error: 'Something went wrong on the server.' });
  });

  return app;
}

module.exports = { createApp };
