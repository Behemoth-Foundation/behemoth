/**
 * =============================================================================
 * utils/audit.js — Behemoth's audit log (JSON lines, SIEM-ready)
 * =============================================================================
 * EVERY Behemoth sign-in, refusal and action is written as ONE JSON object on
 * ONE line in server/logs/behemoth-audit.json (BEHEMOTH_AUDIT_FILE), using
 * common SIEM field names (srcip, srcuser, event, severity…), so an external
 * SIEM agent (e.g. Wazuh) can read it with a plain JSON decoder — and
 * Behemoth's own SOC reads it too (soc/collector.js):
 *
 *   {"timestamp":"…","app":"behemoth","log_type":"audit","event":"console.login.success",
 *    "category":"authentication","severity":"medium","outcome":"success","srcip":"…","srcuser":"admin"}
 *
 * NEVER pass secrets in: .env changes log the KEY names only, never values.
 * JSON.stringify escapes newlines, so a crafted value can't forge extra lines.
 *
 * The last 2,000 events are also kept in memory.
 *
 *   const audit = require('../utils/audit');
 *   audit.event('console.login.failed', req, { srcuser: name, message: '…' });
 * =============================================================================
 */

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const config = require('../config/env');
const log = require('./logger')('audit');

// -----------------------------------------------------------------------------
// Event catalogue — the ONLY event names written (a fixed list, so SIEM rules
// can rely on it). Behemoth sign-ins are 'medium' even when they succeed: someone just got
// access to the server itself, which is worth seeing in the SIEM.
// -----------------------------------------------------------------------------
const EVENTS = {
  'console.login.success': { category: 'authentication', severity: 'medium', outcome: 'success' },
  'console.login.failed': { category: 'authentication', severity: 'medium', outcome: 'failure' },
  'console.2fa.failed': { category: 'authentication', severity: 'medium', outcome: 'failure' },
  'console.logout': { category: 'authentication', severity: 'info', outcome: 'success' },
  'console.stepup.success': { category: 'authentication', severity: 'low', outcome: 'success' },
  'console.stepup.failed': { category: 'authentication', severity: 'medium', outcome: 'failure' },
  'console.access.denied': { category: 'access', severity: 'medium', outcome: 'blocked' }, // no session / no step-up
  'console.csrf.blocked': { category: 'access', severity: 'high', outcome: 'blocked' },
  'console.cfaccess.denied': { category: 'access', severity: 'high', outcome: 'blocked' }, // no / fake / expired Cloudflare Access token
  'console.ratelimit.exceeded': { category: 'abuse', severity: 'medium', outcome: 'blocked' },
  // Accounts (the Users app) and people's own account
  'console.user.created': { category: 'account', severity: 'high', outcome: 'success' },
  'console.user.updated': { category: 'account', severity: 'high', outcome: 'success' },
  'console.user.deleted': { category: 'account', severity: 'high', outcome: 'success' },
  'console.user.password_reset': { category: 'account', severity: 'high', outcome: 'success' },
  'console.user.2fa_reset': { category: 'account', severity: 'high', outcome: 'success' },
  'console.user.signed_out': { category: 'account', severity: 'high', outcome: 'success' }, // an admin ended all of someone's sessions
  'console.2fa.enrolled': { category: 'account', severity: 'medium', outcome: 'success' },
  'console.account.password_changed': { category: 'account', severity: 'medium', outcome: 'success' },
  'console.account.password_change_failed': { category: 'account', severity: 'medium', outcome: 'failure' },
  'console.started': { category: 'system', severity: 'info', outcome: 'success' },
  // Env Manager (services/envManager.js) — KEY NAMES only, never values.
  'console.env.applied': { category: 'change', severity: 'high', outcome: 'success' }, // a .env changed (and the new settings came up)
  'console.env.rolled_back': { category: 'change', severity: 'high', outcome: 'failure' }, // didn't come up → previous .env restored
  'console.env.failed': { category: 'change', severity: 'high', outcome: 'failure' },
  // Processes / Services windows (services/processes.js, services/services.js)
  'console.process.signal': { category: 'change', severity: 'high', outcome: 'success' }, // a process was sent TERM / KILL
  'console.service.action': { category: 'change', severity: 'high', outcome: 'success' }, // pm2 / systemctl restart, reload, stop, start
  // Files app (routes/files.js): every change, with the path; refusals too
  'console.file.changed': { category: 'change', severity: 'high', outcome: 'success' },
  'console.file.downloaded': { category: 'access', severity: 'low', outcome: 'success' },
  'console.log.downloaded': { category: 'access', severity: 'low', outcome: 'success' }, // a whole log file was downloaded
  'console.env.revealed': { category: 'access', severity: 'medium', outcome: 'success' }, // someone looked at a secret value
  // SOC (routes/soc.js, soc/response.js)
  'console.soc.block': { category: 'change', severity: 'high', outcome: 'success' }, // a person blocked an address (app block list / UFW)
  'console.soc.unblock': { category: 'change', severity: 'high', outcome: 'success' },
  'console.soc.auto_block': { category: 'change', severity: 'medium', outcome: 'success' }, // a rule blocked an address by itself
  'console.soc.log_source': { category: 'change', severity: 'high', outcome: 'success' }, // a syslog sender was added / removed
  'console.soc.firewall': { category: 'change', severity: 'high', outcome: 'success' }, // a site's firewall settings changed
  'console.soc.rule_changed': { category: 'change', severity: 'high', outcome: 'success' }, // a detection rule switched off / retuned
  'console.soc.abuse_report': { category: 'change', severity: 'medium', outcome: 'success' }, // an address was reported to AbuseIPDB
  'console.soc.vuln_scan': { category: 'access', severity: 'info', outcome: 'success' }, // someone started a vulnerability scan
  'console.soc.vuln_accept': { category: 'change', severity: 'medium', outcome: 'success' }, // a finding's risk was accepted (or un-accepted)
  'console.soc.playbook_changed': { category: 'change', severity: 'medium', outcome: 'success' }, // a playbook was created / edited / deleted
  'console.soc.workflow_changed': { category: 'change', severity: 'high', outcome: 'success' }, // an automation was created / edited / switched on or off / deleted
  'console.soc.workflow_run': { category: 'change', severity: 'medium', outcome: 'success' }, // an admin ran an automation by hand
  'console.uptime.changed': { category: 'change', severity: 'low', outcome: 'success' }, // an uptime monitor was added / changed / deleted
  'console.dbx.query': { category: 'access', severity: 'low', outcome: 'success' }, // an admin browsed a database collection (Database app)
  'console.update.run': { category: 'change', severity: 'high', outcome: 'success' }, // the Updates app started an update (Ubuntu / Node.js / npm / Behemoth)
  'console.backup.changed': { category: 'change', severity: 'medium', outcome: 'success' }, // a backup destination / job changed, approved, tools installed
  'console.backup.run': { category: 'change', severity: 'low', outcome: 'success' }, // a backup / test / unlock started by hand
  'console.backup.restore': { category: 'change', severity: 'high', outcome: 'success' }, // a RESTORE started (files and / or databases)
  'console.notify.changed': { category: 'change', severity: 'low', outcome: 'success' }, // a notification channel / rule / setting changed (never a secret)
  'console.apps.changed': { category: 'change', severity: 'medium', outcome: 'success' }, // an app was switched on / off in the App Store
  'console.maintenance.changed': { category: 'change', severity: 'medium', outcome: 'success' }, // a maintenance window was scheduled / changed / cancelled / ended
  // Deploy center / Jobs (routes/ops.js → the root ops helper)
  'console.ops.action': { category: 'change', severity: 'high', outcome: 'success' }, // deploy, roll back, Ubuntu updates, reboot, run a job now
  'console.ops.refused': { category: 'change', severity: 'high', outcome: 'failure' }, // one of those refused (wrong server code, helper down…)
  // Sites app (routes/sites.js): a site added / changed / removed
  'console.site.created': { category: 'change', severity: 'medium', outcome: 'success' },
  'console.site.updated': { category: 'change', severity: 'medium', outcome: 'success' },
  'console.site.deleted': { category: 'change', severity: 'high', outcome: 'success' },
  // The Behemoth agent (agents/): enrolment, approvals on an agent, removals.
  'console.agent.token': { category: 'change', severity: 'medium', outcome: 'success' },
  'console.agent.enrolled': { category: 'change', severity: 'high', outcome: 'success' },
  'console.agent.changed': { category: 'change', severity: 'medium', outcome: 'success' },
  'console.agent.removed': { category: 'change', severity: 'high', outcome: 'success' },
  'console.agent.action': { category: 'change', severity: 'medium', outcome: 'success' },
  'console.ai.changed': { category: 'change', severity: 'medium', outcome: 'success' }, // the AI app: an engine / model changed (routes/ai.js)
  'console.ai.openclaw.opened': { category: 'access', severity: 'low', outcome: 'success' }, // an admin opened OpenClaw's UI through Behemoth (ai/openclawProxy.js)
  'console.ai.openclaw.denied': { category: 'access', severity: 'medium', outcome: 'blocked' }, // OpenClaw's port refused someone (not signed in / not admin / wrong origin)
  'console.ai.hermes.opened': { category: 'access', severity: 'low', outcome: 'success' }, // an admin opened Hermes Agent's UI through Behemoth (ai/hermesProxy.js)
  'console.ai.hermes.denied': { category: 'access', severity: 'medium', outcome: 'blocked' }, // Hermes Agent's port refused someone
  'console.bhm.call': { category: 'access', severity: 'low', outcome: 'success' }, // a custom app asked Behemoth for something through the bridge (routes/bhm.js)
  'console.bhm.changed': { category: 'change', severity: 'medium', outcome: 'success' }, // a custom app (.bhm) installed / updated / removed (routes/bhm.js)
  'console.vessels.action': { category: 'change', severity: 'medium', outcome: 'success' }, // Vessels: a container / image changed (routes/vessels.js)
  'console.site.hosting': { category: 'change', severity: 'high', outcome: 'success' }, // a site's web server set up / removed (sites/hosting.js)
  'console.agent.updated': { category: 'change', severity: 'high', outcome: 'success' }, // a rolling agent self-update finished (agents/rollout.js)
  'console.soc.triage': { category: 'change', severity: 'info', outcome: 'success' }, // alerts acknowledged / closed, incidents changed
};

const HOST = os.hostname();
const cut = (v, n) => (v == null ? undefined : String(v).slice(0, n));
const normaliseIp = (ip) => {
  const s = String(ip || '').trim();
  return s.startsWith('::ffff:') ? s.slice(7) : s;
};

// -----------------------------------------------------------------------------
// File writer (append-only, 0640 so the wazuh group can read it)
// -----------------------------------------------------------------------------
let stream = null;
try {
  fs.mkdirSync(path.dirname(config.auditFile), { recursive: true });
  stream = fs.createWriteStream(config.auditFile, { flags: 'a', mode: 0o640 });
  stream.on('error', (err) => {
    log.error(`Cannot write ${config.auditFile}: ${err.message} — audit kept in memory only`);
    stream = null;
  });
} catch (err) {
  log.error(`Cannot open ${config.auditFile}: ${err.message} — audit kept in memory only`);
}

const MAX_EVENTS = 2000;
const events = []; // oldest first
let nextId = 1;

/**
 * Record one audit event.
 * @param {keyof EVENTS} name
 * @param {import('express').Request|null} req - for IP / user / URL (optional)
 * @param {Record<string, unknown>} [extra] - srcuser, message, target, keys…
 */
function event(name, req, extra = {}) {
  const def = EVENTS[name];
  if (!def) {
    log.warn(`Unknown audit event "${name}" — not written`);
    return;
  }
  const entry = {
    timestamp: new Date().toISOString(),
    app: 'behemoth',
    log_type: 'audit',
    host: HOST,
    event: name,
    category: def.category,
    severity: extra.severity || def.severity,
    outcome: def.outcome,
    srcip: req ? normaliseIp(req.ip) : undefined,
    srcuser: cut(extra.srcuser ?? req?.session?.user?.username, 80),
    cf_email: cut(req?.cfAccessEmail, 120), // the Cloudflare Access sign-in (middleware/cfAccess.js)
    // Path only — a query string could carry something sensitive.
    url: req ? cut(String(req.originalUrl || '').split('?')[0], 300) : undefined,
    method: req?.method,
    user_agent: req ? cut(req.get('user-agent'), 200) : undefined,
    message: cut(extra.message, 500),
    target: cut(extra.target, 500),
    keys: Array.isArray(extra.keys) ? extra.keys.slice(0, 200).map((k) => cut(k, 80)) : undefined,
  };
  if (stream) stream.write(`${JSON.stringify(entry)}\n`);
  events.push({ id: nextId++, ...entry });
  if (events.length > MAX_EVENTS) events.shift();
  const level = entry.severity === 'high' || entry.severity === 'critical' ? 'warn' : 'info';
  log[level](`${name}${entry.srcuser ? ` user=${entry.srcuser}` : ''}${entry.srcip ? ` ip=${entry.srcip}` : ''}${entry.message ? ` — ${entry.message}` : ''}`);
}

/** Newest-first copy of the in-memory history. */
function recent(limit = 200) {
  return events.slice(-limit).reverse();
}

module.exports = { event, recent, EVENTS };
