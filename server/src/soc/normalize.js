/**
 * =============================================================================
 * soc/normalize.js — Every source's lines → ONE event shape
 * =============================================================================
 *   {
 *     t:        Date                when it happened (the source's own time)
 *     source:   'app' | 'console' | 'ssh' | 'nginx' | 'ufw' | 'host' | 'soc'
 *     app:      WHAT was targeted — 'app' (a managed website / app) |
 *               'console' (Behemoth itself) | 'server' (the server itself:
 *               SSH, firewall, host checks). nginx lines say which site answered (the
 *               "$server_name" field deploy/nginx/*.conf.template add to
 *               the access log); older lines without it have no app.
 *     type:     dotted name, prefixed by source ('app.auth.login.failed',
 *               'ssh.auth.failed', 'nginx.http.probe', 'ufw.blocked'…)
 *     severity: 'info' | 'low' | 'medium' | 'high' | 'critical'
 *     srcip:    the remote address (when there is one)
 *     user:     the account involved (when there is one)
 *     message:  one readable line
 *     fields:   the source-specific details (url, status, port, method…)
 *     raw:      the original line, cut to 2 KB
 *   }
 * The rules (soc/rules.js) only ever look at this shape, so a new source
 * just needs a function here.
 *
 * Functions return null for lines the SOC doesn't keep (e.g. an nginx 200
 * for a normal page — those only count towards the hourly totals).
 * =============================================================================
 */

const { normalise: normaliseIp } = require('./ipSafety');

const RAW_MAX = 2000;
const cut = (v, n) => (v == null ? undefined : String(v).slice(0, n));
const SEVERITIES = ['info', 'low', 'medium', 'high', 'critical'];
const sev = (s, fallback = 'info') => (SEVERITIES.includes(s) ? s : fallback);

// Which app a source's events are about (nginx is decided per line).
const APP_BY_SOURCE = { app: 'app', console: 'console', ssh: 'server', ufw: 'server', host: 'server' };

/** nginx $server_name → app. Behemoth's own site = a host in BEHEMOTH_ORIGIN (or console.*). */
let consoleHosts = null;
function appForServerName(name) {
  const n = String(name || '').toLowerCase();
  if (!n || n === '-' || n === '_') return undefined;
  if (!consoleHosts) {
    consoleHosts = new Set();
    for (const o of require('../config/env').origins || []) {
      try {
        consoleHosts.add(new URL(o).hostname.toLowerCase());
      } catch {
        /* not a URL */
      }
    }
  }
  return consoleHosts.has(n) || n.startsWith('console.') ? 'console' : 'app';
}

/** Drop undefined / empty values so documents stay small (+ fill in the app). */
function clean(e) {
  if (!e.app && APP_BY_SOURCE[e.source]) e.app = APP_BY_SOURCE[e.source];
  for (const k of Object.keys(e)) if (e[k] === undefined || e[k] === '' || e[k] === null) delete e[k];
  if (e.fields) for (const k of Object.keys(e.fields)) if (e.fields[k] === undefined || e.fields[k] === '') delete e.fields[k];
  return e;
}

// -----------------------------------------------------------------------------
// App security logs (SOC_APP_SECURITY_LOGS) + Behemoth's audit log — both
// JSON lines in the same SIEM shape: event, severity, srcip, srcuser,
// message… An app's events get the "app." prefix (event "auth.login.failed"
// → type "app.auth.login.failed").
// -----------------------------------------------------------------------------
function fromJsonLine(j, source) {
  if (!j || !j.event) return null;
  const type = source === 'app' ? `app.${j.event}` : j.event; // Behemoth's own events already start with "console."
  const fields = {
    category: j.category,
    outcome: j.outcome,
    url: cut(j.url, 300),
    method: j.method,
    status: j.http_status || j.status,
    target: cut(j.target, 300),
    dstuser: j.dstuser,
    user_agent: cut(j.user_agent, 200),
    signature: j.details?.signature || j.signature,
  };
  return clean({
    t: new Date(Date.parse(j.timestamp) || Date.now()),
    source,
    type,
    severity: sev(j.severity),
    srcip: j.srcip ? normaliseIp(j.srcip) : undefined,
    user: cut(j.srcuser || j.dstuser, 100),
    message: cut(j.message || j.event, 500),
    fields,
  });
}

const DETAILS_MAX = 24_000;
function safeJsonDetails(d) {
  try {
    const s = JSON.stringify(d);
    // Roomy enough for a honeypot hit's full served file (the package caps it
    // at 20,000 characters) — the Honeypot tab shows it.
    return s.length > DETAILS_MAX ? { note: 'details cut', text: s.slice(0, DETAILS_MAX) } : d;
  } catch {
    return undefined;
  }
}

/**
 * ECS (Elastic Common Schema) JSON — what @behemoth/agent-node writes
 * (packages/agent-node) and many loggers can: nested event.action,
 * source.ip, user.name, http.*… → the flat shape above. Lines that already
 * are flat pass through untouched.
 */
function fromEcs(j) {
  if (!j || typeof j !== 'object' || typeof j.event !== 'object' || !j.event?.action) return j;
  const lvl = String(j.log?.level || '').toLowerCase();
  const severity = j.event.severity_label || (['critical', 'high', 'medium', 'low', 'info'].includes(lvl) ? lvl : lvl === 'error' ? 'high' : lvl === 'warn' || lvl === 'warning' ? 'medium' : 'info');
  return {
    timestamp: j['@timestamp'],
    event: String(j.event.action),
    category: Array.isArray(j.event.category) ? j.event.category[0] : j.event.category,
    outcome: j.event.outcome,
    severity,
    srcip: j.source?.ip || j.client?.ip,
    srcuser: j.user?.name,
    message: j.message,
    url: j.url?.original || j.url?.path,
    method: j.http?.request?.method,
    http_status: j.http?.response?.status_code,
    user_agent: j.user_agent?.original,
    target: j.event.reference || j.file?.path,
    details: j.labels || j.behemoth || undefined,
  };
}

/** A JSON line from security.json / the audit log → event (+ its details, size-capped). */
function fromJson(raw, source) {
  const j = fromEcs(raw);
  const e = fromJsonLine(j, source);
  if (e && j.details && typeof j.details === 'object') e.fields.details = safeJsonDetails(j.details);
  return e;
}

// -----------------------------------------------------------------------------
// SSH (system journal, sshd messages)
// -----------------------------------------------------------------------------
/**
 * @param {string} msg - the journal MESSAGE
 * @param {number} tMs - journal __REALTIME_TIMESTAMP in ms
 */
function fromSsh(msg, tMs) {
  const t = new Date(tMs || Date.now());
  // "Failed password for invalid user admin from 1.2.3.4 port 5555 ssh2"
  let m = msg.match(/^Failed (\S+) for (invalid user )?(\S+) from (\S+) port (\d+)/);
  if (m) {
    return clean({ t, source: 'ssh', type: m[2] ? 'ssh.auth.invalid_user' : 'ssh.auth.failed', severity: 'low', srcip: normaliseIp(m[4]), user: cut(m[3], 100), message: `Failed ${m[1]} for ${m[2] ? 'unknown user ' : ''}${m[3]}`, fields: { method: m[1], port: Number(m[5]) }, raw: cut(msg, RAW_MAX) });
  }
  // "Invalid user oracle from 1.2.3.4 port 5555"
  m = msg.match(/^Invalid user (\S*) from (\S+)(?: port (\d+))?/);
  if (m) {
    return clean({ t, source: 'ssh', type: 'ssh.auth.invalid_user', severity: 'low', srcip: normaliseIp(m[2]), user: cut(m[1] || '(empty)', 100), message: `Unknown user "${m[1]}" tried to sign in`, fields: { port: m[3] ? Number(m[3]) : undefined }, raw: cut(msg, RAW_MAX) });
  }
  // "Accepted publickey for deploy from 1.2.3.4 port 5555 ssh2: ED25519 SHA256:…"
  m = msg.match(/^Accepted (\S+) for (\S+) from (\S+) port (\d+)(?: \S+)?(?:: (\S+) (\S+))?/);
  if (m) {
    return clean({
      t,
      source: 'ssh',
      type: 'ssh.auth.accepted',
      severity: m[1] === 'publickey' ? 'info' : 'high',
      srcip: normaliseIp(m[3]),
      user: cut(m[2], 100),
      message: `${m[2]} signed in with ${m[1] === 'publickey' ? 'an SSH key' : m[1]}`,
      fields: { method: m[1], port: Number(m[4]), keyType: m[5], fingerprint: cut(m[6], 120) },
      raw: cut(msg, RAW_MAX),
    });
  }
  // "Disconnecting authenticating user root 1.2.3.4 port 5555: Too many authentication failures [preauth]"
  m = msg.match(/Too many authentication failures.*?(?:user (\S+) )?(\d{1,3}(?:\.\d{1,3}){3}|[0-9a-f:]+:[0-9a-f:]+) port/i);
  if (m) return clean({ t, source: 'ssh', type: 'ssh.auth.too_many', severity: 'low', srcip: normaliseIp(m[2]), user: cut(m[1], 100), message: 'Too many authentication failures', raw: cut(msg, RAW_MAX) });
  return null;
}

// -----------------------------------------------------------------------------
// nginx access log (combined format; real client IPs via Cloudflare real-IP)
// -----------------------------------------------------------------------------
// Attack paths scanners try. Single-page apps answer unknown paths with
// index.html (200), so a probe is found by its PATH, not by a 404.
const PROBE_SIGNATURES = [
  ['env-file', /\/\.env\b|\.env\.(bak|old|save|local|prod)/i],
  ['git-repo', /\/\.git(\/|$)|\/\.svn\/|\/\.hg\//i],
  ['wordpress', /wp-(admin|login|content|includes|config)|xmlrpc\.php/i],
  ['php', /\.php\d?(\/|$|\?)|phpmyadmin|phpinfo/i],
  ['cgi', /cgi-bin|\.cgi(\/|$)|\.asp(x)?(\/|$)|\.jsp(\/|$)/i],
  ['path-traversal', /\.\.\/|\.\.\\|%2e%2e|\/etc\/passwd|win\.ini|boot\.ini/i],
  ['cloud-creds', /\/\.aws\/|\/\.ssh\/|id_rsa|credentials(\.json)?$|\.docker\/config/i],
  ['config-file', /\/(config|settings|secrets?)\.(json|ya?ml|js|php|ini|xml)$|web\.config|\.htaccess|\.htpasswd|\.DS_Store/i],
  ['backup-file', /\.(sql|bak|backup|old|swp|tar|tgz|zip|7z|gz)$/i],
  ['admin-panel', /\/(actuator|solr|jenkins|manager\/html|druid|telescope|_profiler|server-status|debug\/pprof)\b/i],
  ['injection', /<script|%3cscript|union(\s|%20|\+)+select|('|%27)(\s|%20|\+)*or(\s|%20|\+)+\d|\$\{jndi:|\$%7bjndi|;(\s|%20)*(cat|wget|curl)(\s|%20)/i],
  ['iot-router', /boaform|\/HNAP1|\/goform\/|\/shell\?|setup\.cgi|GponForm/i],
];
// (/console is left out on purpose: Behemoth's own site may share this
// access log and has real /console-ish paths.)

function probeSignature(rawUrl) {
  let url = String(rawUrl || '');
  try {
    url = `${url} ${decodeURIComponent(url)}`;
  } catch {
    /* keep the raw form */
  }
  for (const [name, re] of PROBE_SIGNATURES) if (re.test(url)) return name;
  return null;
}

const NGINX_MONTHS = { Jan: 0, Feb: 1, Mar: 2, Apr: 3, May: 4, Jun: 5, Jul: 6, Aug: 7, Sep: 8, Oct: 9, Nov: 10, Dec: 11 };
// ip - user [30/Oct/2026:14:02:11 +0000] "GET /path HTTP/2.0" 200 123 "referer" "agent"
// …optionally followed by "server_name" (our log_format — see the templates)
const COMBINED = /^(\S+) \S+ (\S+) \[(\d\d)\/(\w{3})\/(\d{4}):(\d\d):(\d\d):(\d\d) ([+-]\d{4})\] "([^"]*)" (\d{3}) (\d+|-)(?: "([^"]*)" "([^"]*)"(?: "([^"]*)")?)?/;

/**
 * One access-log line → { status, event|null }. The status is always
 * returned (the hourly totals count every request); the event only for lines
 * worth keeping: attack-path probes, 4xx and 5xx, and garbage requests.
 */
function fromNginx(line) {
  const m = line.match(COMBINED);
  if (!m) return { status: null, event: null };
  const [, ip, , d, mon, y, hh, mm, ss, tz, request, statusText, bytes, referer, agent, serverName] = m;
  const status = Number(statusText);
  const offsetMin = (tz[0] === '-' ? -1 : 1) * (Number(tz.slice(1, 3)) * 60 + Number(tz.slice(3)));
  const t = new Date(Date.UTC(Number(y), NGINX_MONTHS[mon], Number(d), Number(hh), Number(mm), Number(ss)) - offsetMin * 60_000);
  const [method, url = ''] = request.split(' ');
  const signature = probeSignature(url);
  const malformed = !/^[A-Z]{3,7}$/.test(method || '') || request === '-';
  if (!signature && !malformed && status < 400) return { status, event: null };
  const path = url.split('?')[0];
  let type = 'nginx.http.client_error';
  let severity = 'info';
  if (signature) {
    type = 'nginx.http.probe';
    severity = 'medium';
  } else if (malformed) {
    type = 'nginx.http.malformed';
    severity = 'low';
  } else if (status >= 500) {
    type = 'nginx.http.server_error';
    severity = 'medium';
  } else if (status === 401 || status === 403) {
    type = 'nginx.http.denied';
    severity = 'info';
  } else if (status === 429) {
    type = 'nginx.http.rate_limited';
    severity = 'low';
  }
  return {
    status,
    event: clean({
      t,
      source: 'nginx',
      app: appForServerName(serverName),
      type,
      severity,
      srcip: normaliseIp(ip),
      message: `${method} ${cut(path, 200)} → ${status}${signature ? ` (probe: ${signature})` : ''}`,
      // Path only in fields — a query string can carry tokens.
      fields: { site: serverName && serverName !== '-' ? cut(serverName, 100) : undefined, method: cut(method, 16), url: cut(path, 300), status, bytes: bytes === '-' ? 0 : Number(bytes), signature, referer: referer && referer !== '-' ? cut(referer, 200) : undefined, user_agent: agent && agent !== '-' ? cut(agent, 200) : undefined },
    }),
  };
}

// -----------------------------------------------------------------------------
// UFW kernel log lines ("[UFW BLOCK] IN=eth0 … SRC=1.2.3.4 … PROTO=TCP … DPT=23")
// -----------------------------------------------------------------------------
/** → { ip, proto, port } or null. (The collector aggregates these per minute.) */
function parseUfw(msg) {
  if (!/\[UFW BLOCK\]/.test(msg)) return null;
  const src = msg.match(/\bSRC=(\S+)/);
  if (!src) return null;
  const proto = (msg.match(/\bPROTO=(\S+)/) || [])[1] || '?';
  const port = Number((msg.match(/\bDPT=(\d+)/) || [])[1]) || null;
  return { ip: normaliseIp(src[1]), proto, port };
}

// -----------------------------------------------------------------------------
// Syslog (RFC 5424 / RFC 3164) + CEF + pfSense / OPNsense filterlog — what
// external firewalls and servers send to Behemoth's syslog listener
// (soc/syslog.js). Each parser returns null for what it doesn't understand.
// -----------------------------------------------------------------------------
const SYSLOG_SEV = ['critical', 'critical', 'critical', 'high', 'medium', 'low', 'info', 'info']; // emerg…debug

/**
 * One syslog message → { t, host, app, severity, msg }.
 *   RFC 5424: <PRI>1 TIMESTAMP HOST APP PROCID MSGID [SD…] MSG
 *   RFC 3164: <PRI>Mmm dd hh:mm:ss HOST TAG[pid]: MSG
 * Anything else: the whole text as msg.
 */
function parseSyslog(raw) {
  const s = String(raw || '').replace(/[\r\n]+$/, '');
  const m = s.match(/^<(\d{1,3})>(.*)$/s);
  const pri = m ? Number(m[1]) : null;
  const rest = m ? m[2] : s;
  const severity = pri != null ? SYSLOG_SEV[pri % 8] : 'info';
  const r5424 = rest.match(/^1 (\S+) (\S+) (\S+) (\S+) (\S+) (-|(?:\[(?:[^\]\\]|\\.)*\])+)\s?(.*)$/s);
  if (r5424) {
    const t = Date.parse(r5424[1]);
    return { t: Number.isFinite(t) ? new Date(t) : new Date(), host: r5424[2] === '-' ? '' : r5424[2], app: r5424[3] === '-' ? '' : r5424[3], severity, msg: r5424[7].replace(/^\uFEFF/, '') };
  }
  const r3164 = rest.match(/^([A-Z][a-z]{2} [ \d]\d \d\d:\d\d:\d\d) (\S+) ([^:\[\s]+)(?:\[\d+\])?: ?(.*)$/s);
  if (r3164) {
    const t = Date.parse(`${r3164[1]} ${new Date().getFullYear()}`);
    return { t: Number.isFinite(t) && t < Date.now() + 86_400_000 ? new Date(t) : new Date(), host: r3164[2], app: r3164[3], severity, msg: r3164[4] };
  }
  return { t: new Date(), host: '', app: '', severity, msg: rest };
}

/** "CEF:0|Vendor|Product|1.0|sig|Name|7|src=1.2.3.4 act=blocked …" → parts (null if not CEF). */
function parseCef(text) {
  const i = String(text || '').indexOf('CEF:');
  if (i < 0) return null;
  const s = text.slice(i + 4);
  // 7 header fields separated by unescaped |, then the extension.
  const head = [];
  let cur = '';
  let k = 0;
  for (; k < s.length && head.length < 7; k += 1) {
    const c = s[k];
    if (c === '\\' && (s[k + 1] === '|' || s[k + 1] === '\\')) {
      cur += s[k + 1];
      k += 1;
    } else if (c === '|') {
      head.push(cur);
      cur = '';
    } else cur += c;
  }
  if (head.length < 7) return null;
  const ext = {};
  // key=value pairs; a value runs until the next " key=" (values may hold spaces).
  const re = /(?:^|\s)([A-Za-z0-9_.]{1,40})=((?:\\=|[^=])*?)(?=\s[A-Za-z0-9_.]{1,40}=|\s*$)/g;
  let mm;
  const extText = s.slice(k);
  while ((mm = re.exec(extText))) ext[mm[1]] = mm[2].replace(/\\=/g, '=').replace(/\\n/g, ' ').replace(/\\\\/g, '\\').trim();
  return { version: head[0], vendor: head[1], product: head[2], deviceVersion: head[3], signature: head[4], name: head[5], severity: head[6], ext };
}

const cefSeverity = (v) => {
  const n = Number(v);
  if (Number.isFinite(n)) return n >= 9 ? 'critical' : n >= 7 ? 'high' : n >= 4 ? 'medium' : n >= 1 ? 'low' : 'info';
  const s = String(v || '').toLowerCase();
  return s === 'very-high' ? 'critical' : SEVERITIES.includes(s) ? s : 'info';
};
const DENY_RE = /deny|denied|drop|block|reject/i;

/** A CEF message → event: a firewall denial → fw.blocked, anything else → cef.event. */
function fromCef(text, { t = new Date(), host = '' } = {}) {
  const c = parseCef(text);
  if (!c) return null;
  const e = c.ext;
  const src = e.src || e.sourceAddress || e.c6a2;
  const action = e.act || e.deviceAction || e.outcome || '';
  const denied = DENY_RE.test(action) || (DENY_RE.test(c.name) && !/allow|accept|permit/i.test(action));
  const ts = Number(e.rt) ? new Date(Number(e.rt)) : Date.parse(e.rt || '') ? new Date(Date.parse(e.rt)) : t;
  const fields = {
    vendor: cut(c.vendor, 60),
    product: cut(c.product, 60),
    signature: cut(c.signature, 100),
    name: cut(c.name, 200),
    action: cut(action, 60),
    dst: e.dst,
    dport: e.dpt ? Number(e.dpt) : undefined,
    proto: e.proto,
    url: cut(e.request, 300),
    host: cut(host || e.dvchost, 100),
  };
  return clean({
    t: ts,
    source: 'external',
    type: denied ? 'fw.blocked' : 'cef.event',
    severity: denied ? 'info' : cefSeverity(c.severity),
    srcip: src ? normaliseIp(src) : undefined,
    user: cut(e.suser || e.duser, 100),
    message: cut(`${c.vendor} ${c.product}: ${c.name}${action ? ` (${action})` : ''}`, 500),
    fields: denied ? { ...fields, count: 1, ports: e.dpt ? [Number(e.dpt)] : [] } : fields,
  });
}

/**
 * pfSense / OPNsense "filterlog" CSV → { action, ip, port, proto } (null if
 * not one). Only the fields needed: action, IP version, source, dest port.
 */
function parseFilterlog(msg) {
  const f = String(msg || '').split(',');
  if (f.length < 20) return null;
  const action = f[6];
  if (!/^(block|reject|pass|match)$/.test(action)) return null;
  if (f[8] === '4') return { action, ip: f[18], proto: f[16], port: Number(f[21]) || null };
  if (f[8] === '6') return { action, ip: f[15], proto: f[12], port: Number(f[18]) || null };
  return null;
}

/** Synthetic events (scheduled checks, the SOC itself). */
function make({ t = new Date(), source, app, type, severity = 'info', srcip, user, message, fields }) {
  return clean({ t, source, app, type, severity: sev(severity), srcip, user, message: cut(message, 500), fields: fields || {} });
}

module.exports = { fromJson, fromSsh, fromNginx, parseUfw, parseSyslog, parseCef, fromCef, parseFilterlog, make, probeSignature, SEVERITIES, APP_NAMES: { app: 'App', console: 'Behemoth', server: 'Server' } };
