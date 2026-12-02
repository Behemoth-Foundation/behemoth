/**
 * =============================================================================
 * server.js — Starts the Behemoth API
 * =============================================================================
 *   npm start      (production: run by the service manager deploy.sh sets up)
 *   npm run dev    (nodemon, restarts on file / .env changes)
 *
 * Listens on 127.0.0.1:BEHEMOTH_PORT only. The way in is Nginx (HTTPS) on
 * Behemoth's own domain, optionally behind Cloudflare Access.
 * =============================================================================
 */

const config = require('./config/env');
const db = require('./config/db');
const audit = require('./utils/audit');
const log = require('./utils/logger')('server');

async function main() {
  await db.connect();
  // App Store: which apps are switched off (before any route or timer asks).
  await require('./services/apps').load();
  const { createApp } = require('./app'); // after connect: the session store needs the client
  const app = createApp();
  // Overview charts: start sampling CPU / memory / network right away, so
  // there's history the first time someone opens the window.
  // (Only while the Overview app is on — App Store; stopped / started on the switch.)
  const apps = require('./services/apps');
  apps.lifecycle('overview', { start: () => require('./services/systemStats').start(), stop: () => require('./services/systemStats').stop() });
  // SOC: collector + detection rules + scheduled checks (src/soc/). A failure
  // here never stops Behemoth itself.
  if (config.soc.enabled) require('./soc').start().catch((err) => log.error(`SOC failed to start: ${err.message}`));
  // Uptime & SSL monitor (src/uptime/): its own timers; raises SOC events when the SOC is on.
  // (Only while the Uptime app is on — started / stopped by the App Store switch.)
  // Updates (src/updates/): ends an update's maintenance window, re-scans after.
  apps.lifecycle('updates', { start: () => require('./updates').start() });
  // Backups scheduler (src/backups/): only while the Backups app is on.
  apps.lifecycle('backups', { start: () => require('./backups').start(), stop: () => require('./backups').stop() });
  // + the public status pages (src/status/): their static files, every minute.
  // (One lifecycle per app — both start and stop together.)
  apps.lifecycle('uptime', {
    start: async () => {
      await require('./uptime').start();
      require('./status').start();
    },
    stop: () => {
      require('./uptime').stop();
      require('./status').stop();
    },
  });
  // Notifications (src/notify/): listens to the bus, sends through each channel.
  require('./notify').start().catch((err) => log.error(`Notifications failed to start: ${err.message}`));
  // Maintenance windows + change log (src/maintenance/).
  require('./maintenance').start().catch((err) => log.error(`Maintenance windows failed to start: ${err.message}`));
  // Sites → hosting (sites/hosting.js): finishes the web-server runs (Phase 16).
  require('./sites/hosting').start();
  // Deploy center / Jobs: run history (the actions themselves go to the root ops helper).
  require('./services/ops').start().catch((err) => log.error(`Ops failed to start: ${err.message}`));

  const server = app.listen(config.port, config.host, () => {
    log.info(`Behemoth listening on http://${config.host}:${config.port} (${config.nodeEnv})`);
    // Cloudflare Access is optional (an extra sign-in in front of Behemoth).
    if (config.isProduction && !(config.cfAccess.teamDomain && config.cfAccess.aud)) {
      log.info('Cloudflare Access token check is off (optional — set BEHEMOTH_CF_ACCESS_TEAM_DOMAIN and BEHEMOTH_CF_ACCESS_AUD to use it)');
    }
    if (config.devSkipLogin) log.warn(`DEV_SKIP_LOGIN is ON — no sign-in at all, everyone is ${config.devLoginAs || 'the first admin'} (local testing only)`);
    if (config.devSkipSecurityPrompts) log.warn('DEV_SKIP_SECURITY_PROMPTS is ON — no 2FA code at sign-in or for risky actions (local testing only)');
    audit.event('console.started', null, { message: `pid ${process.pid}` });
    // Restarted for a change to Behemoth's OWN .env? Then it worked —
    // note it (and stop the roll-back watchdog). services/envManager.js.
    require('./services/envManager').confirmStartup();
  });

  // The AI agents' own origins (ai/agentProxy.js): one more loopback port per
  // agent that passes a signed-in admin through to it (OpenClaw, Hermes Agent).
  // Not in a container (they run only where Vessels runs on this server).
  const agentServers = config.container ? [] : [require('./ai/openclawProxy').start(), require('./ai/hermesProxy').start()];

  // Graceful shutdown (PM2 reload / Ctrl-C): stop accepting, finish requests, close DB.
  let stopping = false;
  const stop = (signal) => {
    if (stopping) return;
    stopping = true;
    log.info(`${signal} — shutting down`);
    for (const s of agentServers) {
      s.close();
      s.closeAllConnections?.();
    }
    server.close(async () => {
      await db.close().catch(() => {});
      process.exit(0);
    });
    setTimeout(() => process.exit(0), 8000).unref();
  };
  process.on('SIGINT', () => stop('SIGINT'));
  process.on('SIGTERM', () => stop('SIGTERM'));
}

main().catch((err) => {
  log.error(`Start-up failed: ${err.message}`);
  process.exit(1);
});
