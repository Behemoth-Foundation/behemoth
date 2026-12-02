/**
 * =============================================================================
 * @behemoth/agent-node — connect a Node app (Express, Connect, plain http)
 * to Behemoth. No dependencies.
 * =============================================================================
 *   securityLog()         security events as ECS JSON lines (→ the SOC, via
 *                         the Behemoth agent shipping that file)
 *   blocklist()           refuse what the SOC blocks (pulls its feed)
 *   honeypot()            decoy paths + canary secrets for scanners
 *   maintenanceWebhook()  Behemoth's signed maintenance notices (+ maintenance)
 *   verifyWebhook()       the Standard Webhooks check on its own
 *   clientIp()            the client's address, cleaned up
 * See README.md for a complete example.
 * =============================================================================
 */

const { securityLog } = require('./lib/securityLog');
const { blocklist } = require('./lib/blocklist');
const { honeypot } = require('./lib/honeypot');
const { maintenanceWebhook, verifyWebhook, maintenance } = require('./lib/webhook');
const { clientIp } = require('./lib/ip');

module.exports = { securityLog, blocklist, honeypot, maintenanceWebhook, verifyWebhook, maintenance, clientIp };
