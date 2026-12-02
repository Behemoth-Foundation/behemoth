/**
 * =============================================================================
 * soc/index.js — Starts the SOC (called from server.js when SOC_ENABLED)
 * =============================================================================
 *   collector.js  reads every source every SOC_POLL_SECONDS
 *   engine.js     saves events, runs rules.js, raises alerts.js
 *   alerts.js     → incidents.js (high / critical) → response.js (auto-block)
 *   checks.js     firewall / file integrity / updates, every 5 minutes
 *   response.js   block / unblock + the expiry sweep (every minute)
 *   queries.js    what the Security window's SOC tabs read
 *   vuln/         the vulnerability scanner (schedule: VULN_SCAN_EVERY_HOURS)
 *   workflows/    automations: SOC events (bus.js) → steps (Automations tab)
 * =============================================================================
 */

const store = require('./store');
const engine = require('./engine');
const collector = require('./collector');
const checks = require('./checks');
const response = require('./response');
const vuln = require('./vuln');
const workflows = require('./workflows/engine');
const log = require('../utils/logger')('soc');

async function start() {
  await store.ensureIndexes();
  await engine.loadRules();
  collector.start();
  checks.start();
  response.start();
  vuln.start();
  await workflows.start();
  // External senders (firewalls, other servers) — only when a port is set.
  await require('./syslog').start().catch((err) => log.warn(`syslog listener: ${err.message}`));
  log.info('SOC started (collector, rules, checks, block sweep)');
}

function stop() {
  collector.stop();
  require('./syslog').stop();
}

module.exports = { start, stop };
