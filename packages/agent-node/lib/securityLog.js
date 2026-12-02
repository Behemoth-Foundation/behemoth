/**
 * =============================================================================
 * @behemoth/agent-node — lib/securityLog.js: security events as ECS JSON lines
 * =============================================================================
 *   const security = securityLog({ file: '/var/log/shop/security.json', service: 'shop' });
 *   security.authFailed(req, 'alice', 'wrong password');
 *   security.authSucceeded(req, 'alice');
 *   security.accessDenied(req, 'not an admin');
 *   security.threat(req, 'sql_injection', 'UNION SELECT in ?q=', 'high');
 *   security.event('order.refunded', { req, user: 'alice', outcome: 'success' });
 *
 * One JSON object per line, Elastic Common Schema field names (so any SIEM
 * understands it, and Behemoth's SOC reads it — add the file to the site in
 * the Sites app as format "json-ecs"; the Behemoth agent ships it):
 *   @timestamp, ecs.version, event { action, category, outcome, kind,
 *   severity_label }, log.level, message, service.name, source.ip,
 *   user.name, url.path, http.request.method, http.response.status_code,
 *   user_agent.original, labels { … your extra fields }
 * The SOC turns event.action "auth.login.failed" into "app.auth.login.failed".
 *
 * Never put secrets in it: passwords, tokens and cookies are NOT logged
 * (only the user name you pass). Lines are capped at 32 KB. Rotate the file
 * with logrotate (copytruncate or create — both are followed).
 * =============================================================================
 */

const fs = require('node:fs');
const path = require('node:path');
const { clientIp } = require('./ip');

const ECS_VERSION = '8.11.0';
// Longest line written: room for a honeypot's full served file (≤ 20 KB).
const MAX_LINE = 32 * 1024;
const SEVERITIES = ['info', 'low', 'medium', 'high', 'critical'];
const LEVEL = { info: 'info', low: 'info', medium: 'warn', high: 'error', critical: 'critical' };
const cut = (v, n) => (v == null ? undefined : String(v).slice(0, n));

function securityLog({ file, service = 'app', onError = (err) => console.error(`[behemoth security log] ${err.message}`) } = {}) {
  if (!file) throw new Error('securityLog: give it a file (e.g. /var/log/<app>/security.json).');
  fs.mkdirSync(path.dirname(file), { recursive: true });
  let stream = null;
  const open = () => {
    stream = fs.createWriteStream(file, { flags: 'a', mode: 0o640 });
    stream.on('error', (err) => {
      onError(err);
      stream = null;
    });
  };

  /** Write one event. opts: { req, user, outcome, category, severity, message, status, labels } */
  function event(action, opts = {}) {
    const req = opts.req;
    const severity = SEVERITIES.includes(opts.severity) ? opts.severity : 'info';
    const doc = {
      '@timestamp': new Date().toISOString(),
      ecs: { version: ECS_VERSION },
      event: {
        action: String(action),
        category: opts.category ? [String(opts.category)] : undefined,
        outcome: opts.outcome || undefined, // success | failure | unknown
        kind: 'event',
        severity_label: severity,
      },
      log: { level: LEVEL[severity] },
      message: cut(opts.message || action, 1000),
      service: { name: service },
      source: req ? { ip: clientIp(req) || undefined } : undefined,
      user: opts.user ? { name: cut(opts.user, 200) } : undefined,
      url: req ? { path: cut((req.originalUrl || req.url || '').split('?')[0], 500) } : undefined,
      http: req ? { request: { method: req.method }, response: opts.status ? { status_code: Number(opts.status) } : undefined } : undefined,
      user_agent: req?.headers?.['user-agent'] ? { original: cut(req.headers['user-agent'], 300) } : undefined,
      labels: opts.labels && typeof opts.labels === 'object' ? opts.labels : undefined,
    };
    let line = JSON.stringify(doc);
    if (line.length > MAX_LINE && doc.labels) {
      // Too long: shorten the biggest label (e.g. a honeypot's served file),
      // keep the rest.
      const [k, v] = Object.entries(doc.labels).sort((a, b) => String(b[1]).length - String(a[1]).length)[0];
      const room = Math.max(200, String(v).length - (line.length - MAX_LINE) - 100);
      line = JSON.stringify({ ...doc, labels: { ...doc.labels, [k]: `${String(v).slice(0, room)}\n… (cut — the log line was too long)` } });
    }
    if (line.length > MAX_LINE) line = JSON.stringify({ ...doc, labels: { note: 'labels cut (line too long)' }, message: cut(doc.message, 500) });
    if (!stream) open();
    stream?.write(`${line}\n`);
  }

  return {
    event,
    authFailed: (req, user, reason) => event('auth.login.failed', { req, user, outcome: 'failure', category: 'authentication', severity: 'low', message: `Sign-in failed${user ? ` for ${user}` : ''}${reason ? `: ${reason}` : ''}` }),
    authSucceeded: (req, user) => event('auth.login.success', { req, user, outcome: 'success', category: 'authentication', message: `${user} signed in` }),
    accessDenied: (req, reason, user) => event('access.denied', { req, user, outcome: 'failure', category: 'iam', severity: 'low', status: 403, message: `Access denied${reason ? `: ${reason}` : ''}` }),
    threat: (req, kind, message, severity = 'medium') => event(`threat.${String(kind).replace(/[^\w.-]/g, '_')}`, { req, outcome: 'failure', category: 'intrusion_detection', severity, message }),
    close: () => new Promise((res) => (stream ? stream.end(res) : res())),
  };
}

module.exports = { securityLog, ECS_VERSION };
