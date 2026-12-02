/**
 * =============================================================================
 * soc/rules.js — The detection rules (a FIXED catalogue)
 * =============================================================================
 * Each rule:
 *   id, title, description   shown in the Rules tab
 *   severity                 default severity of what it raises
 *   mitre                    the MITRE ATT&CK technique it watches for
 *   types                    the event types it looks at (soc/normalize.js);
 *                            'prefix.*' = every type starting with 'prefix.'
 *   params                   tunable numbers (threshold, windowMin…) — admins
 *                            can change them, or switch the rule off, in the
 *                            Rules tab (saved in socState "rules")
 *   autoBlock                null | 'ufw' | 'app' | 'both' — what to block
 *                            automatically when it fires (SOC_AUTO_BLOCK)
 *   evaluate(ev, p, ctx)     → null, or { entity, message, severity?, details? }
 *
 * ctx (soc/engine.js):
 *   ctx.count(types, by, value, sinceMs)   how many events of these types
 *        came from this ip / user ('all' = from anyone) since that time.
 *        UFW events count their packets, not 1.
 *   ctx.isNew(kind, value, ev)  true the first time a value is seen for
 *        that kind (e.g. "app-login:alice" + IP), remembered 90 days.
 *        Never true for backfill events (the first poll on a new server).
 *   ctx.trusted(ip)             office / SOC_TRUSTED_IPS (soc/ipSafety.js)
 *
 * entity = what the alert is ABOUT: { kind: 'ip'|'user'|'host'|'file', value }.
 * Alerts with the same rule + entity are merged (soc/alerts.js).
 * =============================================================================
 */

const MIN = 60 * 1000;
const ip = (ev) => ({ kind: 'ip', value: ev.srcip });

const SSH_FAIL = ['ssh.auth.failed', 'ssh.auth.invalid_user', 'ssh.auth.too_many'];
const APP_FAIL = ['app.auth.login.failed', 'app.auth.2fa.failed'];
const WEB_4XX = ['nginx.http.client_error', 'nginx.http.denied', 'nginx.http.malformed', 'nginx.http.rate_limited'];
const BEHEMOTH_FAIL = ['console.login.failed', 'console.2fa.failed', 'console.stepup.failed'];

const RULES = [
  // ---------------------------------------------------------------------------
  // SSH
  // ---------------------------------------------------------------------------
  {
    id: 'ssh.bruteforce',
    title: 'SSH password guessing',
    description: 'Many failed SSH sign-ins from one address. Blocked in the server firewall (UFW).',
    severity: 'high',
    mitre: 'T1110.001 Brute Force: Password Guessing',
    types: SSH_FAIL,
    params: { threshold: 10, windowMin: 10 },
    autoBlock: 'ufw',
    evaluate(ev, p, ctx) {
      if (!ev.srcip || ctx.trusted(ev.srcip)) return null;
      const n = ctx.count(SSH_FAIL, 'ip', ev.srcip, ev.t - p.windowMin * MIN);
      if (n < p.threshold) return null;
      return { entity: ip(ev), message: `${n} failed SSH sign-ins in ${p.windowMin} min (last user tried: ${ev.user || '?'})`, details: { attempts: n, lastUser: ev.user } };
    },
  },
  {
    id: 'ssh.success_after_failures',
    title: 'SSH sign-in after failed attempts',
    description: 'An address that was failing to sign in suddenly got in — a guessed password or a stolen key.',
    severity: 'critical',
    mitre: 'T1078 Valid Accounts',
    types: ['ssh.auth.accepted'],
    params: { failures: 3, windowMin: 60 },
    autoBlock: null,
    evaluate(ev, p, ctx) {
      const n = ctx.count(SSH_FAIL, 'ip', ev.srcip, ev.t - p.windowMin * MIN);
      if (n < p.failures) return null;
      return { entity: ip(ev), message: `${ev.user} signed in over SSH after ${n} failed attempts from the same address`, details: { user: ev.user, failures: n, method: ev.fields?.method } };
    },
  },
  {
    id: 'ssh.password_login',
    title: 'SSH sign-in with a password',
    description: 'Password sign-ins are switched off on this server — one succeeding means the SSH settings changed.',
    severity: 'critical',
    mitre: 'T1098 Account Manipulation',
    types: ['ssh.auth.accepted'],
    params: {},
    autoBlock: null,
    evaluate(ev) {
      if (ev.fields?.method === 'publickey') return null;
      return { entity: ip(ev), message: `${ev.user} signed in over SSH with ${ev.fields?.method || 'a password'}`, details: { user: ev.user } };
    },
  },
  {
    id: 'ssh.new_ip',
    title: 'SSH sign-in from a new address',
    description: 'A successful SSH sign-in from an address not seen in the last 90 days (trusted addresses excepted).',
    severity: 'high',
    mitre: 'T1078 Valid Accounts',
    types: ['ssh.auth.accepted'],
    params: {},
    autoBlock: null,
    async evaluate(ev, p, ctx) {
      if (ctx.trusted(ev.srcip)) return null;
      if (!(await ctx.isNew('ssh-ip', ev.srcip, ev))) return null;
      return { entity: ip(ev), message: `${ev.user} signed in over SSH from an address never seen before`, details: { user: ev.user, fingerprint: ev.fields?.fingerprint } };
    },
  },

  // ---------------------------------------------------------------------------
  // Apps (security events from SOC_APP_SECURITY_LOGS — an app's own log of
  // sign-ins, account changes, threats it detected…)
  // ---------------------------------------------------------------------------
  {
    id: 'app.threat',
    title: 'An app flagged an attacker',
    description: "The app's own detection (scanner or password guessing). Blocked in the app block list.",
    severity: 'high',
    mitre: 'T1595 Active Scanning / T1110 Brute Force',
    types: ['app.threat.*'], // any threat an app reports (threat.<kind>)
    params: {},
    autoBlock: 'app',
    evaluate(ev, p, ctx) {
      if (!ev.srcip || ctx.trusted(ev.srcip)) return null;
      return { entity: ip(ev), message: ev.message || ev.type, details: ev.fields?.details };
    },
  },
  {
    id: 'app.success_after_failures',
    title: 'App sign-in after failed attempts',
    description: 'An account signed in right after a run of wrong passwords / 2FA codes.',
    severity: 'high',
    mitre: 'T1110 Brute Force',
    types: ['app.auth.login.success'],
    params: { failures: 5, windowMin: 30 },
    autoBlock: null,
    evaluate(ev, p, ctx) {
      if (!ev.user) return null;
      const n = ctx.count(APP_FAIL, 'user', ev.user, ev.t - p.windowMin * MIN);
      if (n < p.failures) return null;
      return { entity: { kind: 'user', value: ev.user }, message: `${ev.user} signed in to an app after ${n} failed attempts in ${p.windowMin} min`, details: { ip: ev.srcip, failures: n } };
    },
  },
  {
    id: 'app.login_new_ip',
    title: 'App sign-in from a new address',
    description: "An account signed in from an address it hasn't used in 90 days. Normal for people on phones — low severity, worth a glance for admins.",
    severity: 'low',
    mitre: 'T1078 Valid Accounts',
    types: ['app.auth.login.success'],
    params: {},
    autoBlock: null,
    async evaluate(ev, p, ctx) {
      if (!ev.user || !ev.srcip || ctx.trusted(ev.srcip)) return null;
      if (!(await ctx.isNew(`app-login:${ev.user}`, ev.srcip, ev))) return null;
      return { entity: { kind: 'user', value: ev.user }, message: `${ev.user} signed in to an app from a new address (${ev.srcip})`, details: { ip: ev.srcip } };
    },
  },
  {
    id: 'app.account_change',
    title: 'App account change',
    description: 'A team member was added, changed or removed, or an admin reset a password.',
    severity: 'medium',
    mitre: 'T1098 Account Manipulation',
    types: ['app.account.user.created', 'app.account.user.updated', 'app.account.user.deleted', 'app.auth.password.reset_by_admin'],
    params: {},
    autoBlock: null,
    evaluate(ev) {
      const who = ev.fields?.dstuser || ev.fields?.target || ev.user || '?';
      return { entity: { kind: 'user', value: who }, severity: ev.type.endsWith('deleted') ? 'high' : 'medium', message: `${ev.message || ev.type}${ev.user && ev.user !== who ? ` (by ${ev.user})` : ''}` };
    },
  },
  {
    id: 'app.access_abuse',
    title: 'Forged requests to an app',
    description: 'Repeated webhook-signature failures or cross-site (CSRF) requests from one address.',
    severity: 'high',
    mitre: 'T1190 Exploit Public-Facing Application',
    types: ['app.webhook.auth_failed', 'app.csrf.origin_blocked'],
    params: { threshold: 5, windowMin: 10 },
    autoBlock: 'app',
    evaluate(ev, p, ctx) {
      if (!ev.srcip || ctx.trusted(ev.srcip)) return null;
      const n = ctx.count(this.types, 'ip', ev.srcip, ev.t - p.windowMin * MIN);
      if (n < p.threshold) return null;
      return { entity: ip(ev), message: `${n} forged webhook / cross-site requests in ${p.windowMin} min`, details: { lastType: ev.type, url: ev.fields?.url } };
    },
  },
  {
    id: 'app.access_denied_burst',
    title: 'Repeated "not allowed" in an app',
    description: 'An account keeps hitting pages or actions its role may not use.',
    severity: 'medium',
    mitre: 'T1068 Privilege Escalation attempt',
    types: ['app.access.denied'],
    params: { threshold: 10, windowMin: 10 },
    autoBlock: null,
    evaluate(ev, p, ctx) {
      const by = ev.user ? 'user' : 'ip';
      const value = ev.user || ev.srcip;
      if (!value) return null;
      const n = ctx.count(this.types, by, value, ev.t - p.windowMin * MIN);
      if (n < p.threshold) return null;
      return { entity: { kind: by, value }, message: `${n} refused requests (wrong role) in ${p.windowMin} min`, details: { lastUrl: ev.fields?.url, ip: ev.srcip } };
    },
  },

  // ---------------------------------------------------------------------------
  // Website (nginx — covers both sites and anything hitting the bare IP)
  // ---------------------------------------------------------------------------
  {
    id: 'web.scanner',
    title: 'Website scanner',
    description: 'Requests for attack paths (/.env, wp-login.php, .git…) or a burst of errors from one address. Blocked in the app block list and the server firewall.',
    severity: 'high',
    mitre: 'T1595.003 Active Scanning: Wordlist Scanning',
    types: ['nginx.http.probe', ...WEB_4XX],
    params: { probes: 3, errors: 40, windowMin: 5 },
    autoBlock: 'both',
    evaluate(ev, p, ctx) {
      if (!ev.srcip || ctx.trusted(ev.srcip)) return null;
      const since = ev.t - p.windowMin * MIN;
      const probes = ctx.count(['nginx.http.probe'], 'ip', ev.srcip, since);
      const errors = ctx.count(WEB_4XX, 'ip', ev.srcip, since);
      if (probes < p.probes && errors < p.errors) return null;
      return { entity: ip(ev), message: `${probes} attack-path probe(s) and ${errors} error(s) in ${p.windowMin} min${ev.fields?.signature ? ` — e.g. ${ev.fields.url} (${ev.fields.signature})` : ''}`, details: { probes, errors, lastUrl: ev.fields?.url, userAgent: ev.fields?.user_agent } };
    },
  },
  {
    id: 'web.honeypot',
    title: 'Honeypot tripped',
    description:
      'An attacker fetched one of the fake decoy files an app serves (a bogus /.env, /.git/config, /wp-login.php …). Everything they got is fabricated. Raised as a single alert per address — never auto-blocked and never turned into an incident on its own.',
    severity: 'low',
    mitre: 'T1595 Active Scanning / T1589 Gather Victim Identity Info',
    types: ['app.http.honeypot_hit'],
    params: { windowMin: 60 },
    autoBlock: null, // deception + awareness only; the web.scanner rule still handles real blocking
    evaluate(ev, p, ctx) {
      if (!ev.srcip || ctx.trusted(ev.srcip)) return null;
      const n = ctx.count(this.types, 'ip', ev.srcip, ev.t - p.windowMin * MIN);
      const decoy = ev.fields?.details?.decoy || ev.fields?.url;
      // One merged alert per IP; the message tracks the running count + last bait.
      return {
        entity: ip(ev),
        message: `Took honeypot bait ${n}×${decoy ? ` (last: ${decoy})` : ''} — all decoys are fake`,
        details: { hits: n, lastDecoy: decoy, lastUrl: ev.fields?.url, userAgent: ev.fields?.user_agent },
      };
    },
  },
  {
    id: 'web.honeypot_canary',
    title: 'Honeypot canary used against us',
    description:
      'One of the FAKE credentials planted in a honeypot decoy came back to us in a later request — the attacker read a decoy and actually tried the bait. The credential is worthless, but it proves active, hands-on targeting. Kept at medium ON PURPOSE so it stays a plain alert (high/critical alerts auto-open an incident) — all honeypot activity is alert-only; promote it to an incident by hand if you want to work it.',
    severity: 'medium',
    mitre: 'T1078 Valid Accounts (attempted) / T1555 Credentials from Files',
    types: ['app.http.honeypot_canary'],
    params: {},
    autoBlock: null,
    evaluate(ev) {
      const d = ev.fields?.details || {};
      return {
        entity: ev.srcip ? ip(ev) : { kind: 'host', value: 'honeypot' },
        message: `A planted fake credential was replayed against us${d.fromDecoy ? ` (leaked from ${d.fromDecoy})` : ''}`,
        details: d,
      };
    },
  },
  {
    id: 'web.server_errors',
    title: 'Website errors (5xx) spike',
    description: 'Many server errors in a few minutes — a site may be failing or overloaded.',
    severity: 'high',
    mitre: 'T1499 Endpoint Denial of Service (or a bug)',
    types: ['nginx.http.server_error'],
    params: { threshold: 20, windowMin: 5 },
    autoBlock: null,
    evaluate(ev, p, ctx) {
      const n = ctx.count(this.types, 'all', '*', ev.t - p.windowMin * MIN);
      if (n < p.threshold) return null;
      return { entity: { kind: 'host', value: 'website' }, message: `${n} server errors (5xx) in ${p.windowMin} min — last: ${ev.message}` };
    },
  },

  // ---------------------------------------------------------------------------
  // Behemoth itself
  // ---------------------------------------------------------------------------
  {
    id: 'console.auth_burst',
    title: 'Behemoth sign-in guessing',
    description: 'Repeated wrong passwords / 2FA codes on Behemoth from one address.',
    severity: 'high',
    mitre: 'T1110 Brute Force',
    types: BEHEMOTH_FAIL,
    params: { threshold: 5, windowMin: 15 },
    autoBlock: null,
    evaluate(ev, p, ctx) {
      if (!ev.srcip || ctx.trusted(ev.srcip)) return null;
      const n = ctx.count(BEHEMOTH_FAIL, 'ip', ev.srcip, ev.t - p.windowMin * MIN);
      if (n < p.threshold) return null;
      return { entity: ip(ev), message: `${n} failed Behemoth sign-in / 2FA attempts in ${p.windowMin} min${ev.user ? ` (user ${ev.user})` : ''}` };
    },
  },
  {
    id: 'console.cfaccess_denied',
    title: 'Behemoth reached without Cloudflare Access',
    description: 'Requests with a missing, fake or expired Cloudflare Access token — someone found Behemoth another way.',
    severity: 'high',
    mitre: 'T1190 Exploit Public-Facing Application',
    types: ['console.cfaccess.denied'],
    params: { threshold: 3, windowMin: 10 },
    autoBlock: null,
    evaluate(ev, p, ctx) {
      const value = ev.srcip || '?';
      const n = ctx.count(this.types, 'ip', value, ev.t - p.windowMin * MIN);
      if (n < p.threshold) return null;
      return { entity: { kind: 'ip', value }, message: `${n} Behemoth requests refused by the Cloudflare Access check in ${p.windowMin} min` };
    },
  },
  {
    id: 'console.login_new_ip',
    title: 'Behemoth sign-in from a new address',
    description: "A Behemoth account signed in from an address it hasn't used in 90 days.",
    severity: 'medium',
    mitre: 'T1078 Valid Accounts',
    types: ['console.login.success'],
    params: {},
    autoBlock: null,
    async evaluate(ev, p, ctx) {
      if (!ev.user || !ev.srcip || ctx.trusted(ev.srcip)) return null;
      if (!(await ctx.isNew(`console-login:${ev.user}`, ev.srcip, ev))) return null;
      return { entity: { kind: 'user', value: ev.user }, message: `${ev.user} signed in to Behemoth from a new address (${ev.srcip})`, details: { ip: ev.srcip } };
    },
  },
  {
    id: 'console.sensitive_change',
    title: 'Behemoth account or settings change',
    description: 'Behemoth users added / changed / removed, passwords or 2FA reset, or a .env change that had to be rolled back.',
    severity: 'medium',
    mitre: 'T1098 Account Manipulation',
    types: ['console.user.created', 'console.user.updated', 'console.user.deleted', 'console.user.password_reset', 'console.user.2fa_reset', 'console.user.signed_out', 'console.env.rolled_back', 'console.env.failed'],
    params: {},
    autoBlock: null,
    evaluate(ev) {
      const env = ev.type.startsWith('console.env.');
      return { entity: env ? { kind: 'host', value: 'env' } : { kind: 'user', value: ev.fields?.target || ev.user || '?' }, severity: env ? 'high' : 'medium', message: `${ev.type.replace('console.', '')}: ${ev.message || ev.fields?.target || ''}${ev.user ? ` (by ${ev.user})` : ''}` };
    },
  },

  // ---------------------------------------------------------------------------
  // The server (UFW, scheduled checks)
  // ---------------------------------------------------------------------------
  {
    id: 'external.alert',
    title: 'A firewall / security device raised an alert',
    description: 'A HIGH or CRITICAL event from a device sending CEF to Behemoth (an IPS hit, malware, an attack signature). The device saw it — this brings it into Behemoth\'s alerts and incidents.',
    severity: 'high',
    mitre: 'T1190 Exploit Public-Facing Application',
    types: ['cef.event'],
    params: {},
    autoBlock: null,
    evaluate(ev) {
      if (ev.severity !== 'high' && ev.severity !== 'critical') return null;
      return { entity: ev.srcip ? ip(ev) : { kind: 'host', value: ev.fields?.host || ev.fields?.logSource || 'device' }, severity: ev.severity, message: ev.message, details: { vendor: ev.fields?.vendor, product: ev.fields?.product, signature: ev.fields?.signature, source: ev.fields?.logSource } };
    },
  },
  {
    id: 'ufw.port_scan',
    title: 'Port scan (already dropped by a firewall)',
    description: 'One address knocking on many closed ports — seen by UFW here, an agent, or a firewall sending its logs (syslog / CEF). Already dropped — for awareness only.',
    severity: 'low',
    mitre: 'T1046 Network Service Discovery',
    types: ['ufw.blocked', 'fw.blocked'],
    params: { threshold: 100, windowMin: 10 },
    autoBlock: null,
    evaluate(ev, p, ctx) {
      const n = ctx.count(this.types, 'ip', ev.srcip, ev.t - p.windowMin * MIN);
      if (n < p.threshold) return null;
      return { entity: ip(ev), message: `${n} dropped packets in ${p.windowMin} min (${ev.message})`, details: { ports: ev.fields?.ports } };
    },
  },
  {
    id: 'host.firewall_changed',
    title: 'Firewall rules changed',
    description: "The UFW rules changed outside the SOC's own blocks (deploy.sh, or someone with root).",
    severity: 'high',
    mitre: 'T1562.004 Impair Defenses: Disable or Modify System Firewall',
    types: ['host.firewall.changed'],
    params: {},
    autoBlock: null,
    evaluate(ev) {
      return { entity: { kind: 'host', value: 'ufw' }, message: ev.message, details: ev.fields };
    },
  },
  {
    id: 'host.integrity',
    title: 'Critical file changed',
    description: 'An SSH authorized_keys file, the user list, sudo rules, SSH settings or cron changed.',
    severity: 'high',
    mitre: 'T1098.004 SSH Authorized Keys / T1136 Create Account',
    types: ['host.integrity.changed'],
    params: {},
    autoBlock: null,
    evaluate(ev) {
      return { entity: { kind: 'file', value: ev.fields?.path || '?' }, severity: ev.severity, message: ev.message, details: ev.fields };
    },
  },
  {
    id: 'host.posture',
    title: 'Server maintenance needed',
    description: 'Security updates waiting for more than a few days, or a reboot needed to finish updates.',
    severity: 'low',
    mitre: 'T1190 (unpatched software)',
    types: ['host.updates.security_pending', 'host.reboot_required'],
    params: { days: 3 },
    autoBlock: null,
    evaluate(ev) {
      return { entity: { kind: 'host', value: ev.type }, message: ev.message, details: ev.fields };
    },
  },
  {
    id: 'uptime.down',
    title: 'Website or API down',
    description: 'An uptime monitor (the Uptime app) failed several checks in a row — the site or API is not answering as expected.',
    severity: 'high',
    mitre: 'T1499 (endpoint denial of service) / outage',
    types: ['uptime.down'],
    params: {},
    autoBlock: null,
    evaluate(ev) {
      return { entity: { kind: 'host', value: ev.fields?.monitor || 'uptime' }, severity: ev.severity, message: ev.message, details: ev.fields };
    },
  },
  {
    id: 'uptime.expiring',
    title: 'Certificate or domain expiring',
    description: 'An HTTPS certificate or a domain watched by the Uptime app expires soon (UPTIME_CERT_WARN_DAYS / UPTIME_DOMAIN_WARN_DAYS).',
    severity: 'medium',
    mitre: '—',
    types: ['uptime.expiring'],
    params: {},
    autoBlock: null,
    evaluate(ev) {
      return { entity: { kind: 'host', value: `${ev.fields?.kind || 'expiry'}:${ev.fields?.domain || ev.fields?.monitor}` }, severity: ev.severity, message: ev.message, details: ev.fields };
    },
  },
  {
    id: 'vuln.new_findings',
    title: 'New vulnerabilities found',
    description: 'A vulnerability scan (Security → Vuln Scan) found new high or critical issues — vulnerable packages, exposed ports, weak settings.',
    severity: 'high',
    mitre: 'T1190 (exploit public-facing application)',
    types: ['vuln.scan.new_findings'],
    params: {},
    autoBlock: null,
    evaluate(ev) {
      return { entity: { kind: 'host', value: 'vuln-scan' }, severity: ev.severity, message: ev.message, details: ev.fields };
    },
  },
  {
    id: 'soc.autoblock_cap',
    title: 'Too many automatic blocks',
    description: 'Auto-block hit SOC_AUTO_BLOCK_MAX_PER_HOUR — further automatic blocks are paused for this hour (a large attack, or a rule misfiring).',
    severity: 'high',
    mitre: '—',
    types: ['soc.autoblock.cap_reached'],
    params: {},
    autoBlock: null,
    evaluate(ev) {
      return { entity: { kind: 'host', value: 'auto-block' }, message: ev.message };
    },
  },
];

const RULE_BY_ID = Object.fromEntries(RULES.map((r) => [r.id, r]));

module.exports = { RULES, RULE_BY_ID };
