/**
 * =============================================================================
 * soc/workflows/catalog.js — What automations can react to and do
 * =============================================================================
 * The Automations tab builds its forms from this file (GET /api/soc/
 * workflows/catalog), and the engine (engine.js) only runs what is here:
 *
 *   TRIGGERS   when a workflow starts, and the FIELDS it starts with (usable
 *              in filters and in {{templates}})
 *   OPS        filter comparisons
 *   ACTIONS    the steps. Each: label, help, params (form fields), needs
 *              (ctx fields that must be there, e.g. "ip"), and
 *              run(ctx, params, env) → output (merged into ctx under `as`)
 *              env = { dryRun, by, workflow }. In a dry run (the "Test"
 *              button) actions that change something describe what they
 *              WOULD do instead; look-ups run for real.
 *
 * Templates: "{{ip}} scored {{abuse.score}}%" — any ctx field by dot path.
 *
 * Every action goes through the same code a person would use (blocks pass
 * the safety rails in soc/response.js; reports the checks in abuseipdb.js…)
 * — an automation can never do more than a person could.
 * =============================================================================
 */

const config = require('../../config/env');
const store = require('../store');
const ipSafety = require('../ipSafety');
const { RULE_BY_ID } = require('../rules');
const { SEVERITIES } = require('../normalize');

const httpError = (status, message) => Object.assign(new Error(message), { status });

// -----------------------------------------------------------------------------
// Templates + field paths
// -----------------------------------------------------------------------------
/** "abuse.score" → ctx.abuse.score (undefined when missing). */
function pick(ctx, path) {
  return String(path || '')
    .split('.')
    .reduce((o, k) => (o == null ? undefined : o[k]), ctx);
}

/** "Blocked {{ip}} ({{abuse.score}}%)" → text, missing fields → "". */
function render(tpl, ctx) {
  return String(tpl || '')
    .replace(/\{\{\s*([\w.]+)\s*\}\}/g, (_, p) => {
      const v = pick(ctx, p);
      if (v == null) return '';
      if (v instanceof Date) return v.toISOString();
      return typeof v === 'object' ? JSON.stringify(v) : String(v);
    })
    .slice(0, 2000);
}

// -----------------------------------------------------------------------------
// Triggers
// -----------------------------------------------------------------------------
const COMMON_ENTITY = {
  entityKind: 'What it is about: ip / user / host / file',
  entity: 'The address, user name, host or file',
  ip: 'The IP address (when it is about one)',
};

const TRIGGERS = {
  'alert.new': {
    label: 'New alert',
    help: 'A detection rule raised a new alert (repeats of an open alert do not count).',
    fields: { rule: 'Rule id (e.g. ssh.bruteforce)', ruleTitle: 'Rule name', severity: 'info / low / medium / high / critical', title: 'Alert title', message: 'Alert text', ...COMMON_ENTITY, alertId: 'Alert id', incidentId: 'Its incident (high / critical alerts)' },
  },
  'incident.opened': {
    label: 'Incident opened',
    help: 'The SOC or a person opened an incident.',
    fields: { number: 'Incident number', title: 'Title', severity: 'Severity', ...COMMON_ENTITY, incidentId: 'Incident id', by: 'Who opened it (SOC = automatically)' },
  },
  'incident.status': {
    label: 'Incident status changed',
    help: 'Someone moved an incident (new → investigating → resolved / false positive).',
    fields: { number: 'Incident number', title: 'Title', status: 'New status', previous: 'Old status', severity: 'Severity', ...COMMON_ENTITY, incidentId: 'Incident id', by: 'Who changed it' },
  },
  'vuln.scan.done': {
    label: 'Vulnerability scan finished',
    help: 'A scan (automatic or "Scan now") finished.',
    fields: { status: 'done / failed', newHigh: 'New high + critical findings', critical: 'Open critical findings', high: 'Open high findings', medium: 'Open medium findings', low: 'Open low findings' },
  },
  'block.created': {
    label: 'Address blocked',
    help: 'An address was blocked — by a person, a rule or an automation.',
    fields: { ip: 'The address', auto: 'true when automatic', by: 'Who blocked it', rule: 'Rule (automatic blocks)', targets: 'app / ufw', reason: 'Reason', hours: 'Hours (0 = until unblocked)' },
  },
  'uptime.down': {
    label: 'Website / API went down',
    help: 'An Uptime monitor failed several checks in a row.',
    fields: { monitor: 'Monitor name', url: 'Its address', error: 'What went wrong', message: 'Full text' },
  },
  'uptime.up': {
    label: 'Website / API back up',
    help: 'A monitor that was down answers again.',
    fields: { monitor: 'Monitor name', url: 'Its address', downMinutes: 'How long it was down', message: 'Full text' },
  },
  'uptime.expiring': {
    label: 'Certificate / domain expiring',
    help: 'An HTTPS certificate or domain expires soon (once a day per monitor).',
    fields: { monitor: 'Monitor name', url: 'Its address', kind: 'cert / domain', daysLeft: 'Days left', domain: 'Domain (kind = domain)', message: 'Full text', severity: 'medium / high / critical' },
  },
  'maintenance.start': {
    label: 'Maintenance window starts',
    help: 'A planned maintenance window (Changes app) begins.',
    fields: { title: 'What the maintenance is', affects: 'What it affects', notice: 'The notice for staff', end: 'When it ends' },
  },
  'maintenance.end': {
    label: 'Maintenance window ends',
    help: 'A maintenance window finished (or was ended early).',
    fields: { title: 'What the maintenance was', affects: 'What it affected' },
  },
  schedule: {
    label: 'On a schedule',
    help: 'Every N minutes, or every day at a time (server time).',
    config: [
      { key: 'everyMinutes', label: 'Every … minutes (0 = use the daily time)', type: 'number', min: 0, max: 10080 },
      { key: 'dailyAt', label: 'Every day at (HH:MM)', type: 'text', placeholder: '07:30' },
    ],
    fields: { now: 'When it ran' },
  },
  manual: {
    label: 'Only when run by hand',
    help: 'Runs when an admin presses "Run now".',
    fields: { by: 'Who ran it' },
  },
};

// -----------------------------------------------------------------------------
// Filters
// -----------------------------------------------------------------------------
const num = (v) => (v === '' || v == null ? NaN : Number(v));
const OPS = {
  eq: { label: 'is', test: (a, b) => String(a ?? '') === String(b ?? '') },
  ne: { label: 'is not', test: (a, b) => String(a ?? '') !== String(b ?? '') },
  in: { label: 'is one of (comma list)', test: (a, b) => String(b ?? '').split(',').map((x) => x.trim()).includes(String(a ?? '')) },
  contains: { label: 'contains', test: (a, b) => String(a ?? '').toLowerCase().includes(String(b ?? '').toLowerCase()) },
  not_contains: { label: "doesn't contain", test: (a, b) => !String(a ?? '').toLowerCase().includes(String(b ?? '').toLowerCase()) },
  gte: { label: '≥', test: (a, b) => num(a) >= num(b) },
  lte: { label: '≤', test: (a, b) => num(a) <= num(b) },
  sev_gte: { label: 'severity at least', test: (a, b) => SEVERITIES.indexOf(a) >= SEVERITIES.indexOf(b) && SEVERITIES.indexOf(b) >= 0 },
  exists: { label: 'has a value', test: (a) => a != null && a !== '' },
  missing: { label: 'is empty', test: (a) => a == null || a === '' },
  in_range: { label: 'is inside (IP / CIDR list)', test: (a, b) => Boolean(ipSafety.parse(a)) && ipSafety.listOf(String(b || '').split(',').map((x) => x.trim()).filter(Boolean)).check(ipSafety.parse(a).ip, ipSafety.parse(a).family === 4 ? 'ipv4' : 'ipv6') },
};

/** { conditions: [{ field, op, value }], match: 'all'|'any' } → { pass, why } */
function evaluate(ctx, { conditions = [], match = 'all' } = {}) {
  const results = conditions.map((c) => {
    const op = OPS[c.op];
    const actual = pick(ctx, c.field);
    const ok = op ? op.test(actual, c.value) : false;
    return { ok, text: `${c.field} (${actual === undefined ? 'empty' : JSON.stringify(actual)}) ${op?.label || c.op} ${['exists', 'missing'].includes(c.op) ? '' : JSON.stringify(c.value ?? '')}`.trim() };
  });
  const pass = !results.length || (match === 'any' ? results.some((r) => r.ok) : results.every((r) => r.ok));
  return { pass, results };
}

// -----------------------------------------------------------------------------
// Actions
// -----------------------------------------------------------------------------
const lazy = (m) => require(`../${m}`); // avoid require cycles (incidents ↔ alerts ↔ engine)

const ACTIONS = {
  filter: {
    label: 'Filter — only continue if…',
    help: 'Stops the run here (not a failure) unless the conditions match. Can check anything earlier steps found, e.g. abuse.score ≥ 75.',
    params: [], // conditions + match are edited by their own form
    async run(ctx, p) {
      const r = evaluate(ctx, p);
      return { _stop: !r.pass, passed: r.pass, checks: r.results };
    },
  },
  'abuse.lookup': {
    label: 'Look up the IP on AbuseIPDB',
    help: 'Adds abuse.score (0-100), abuse.countryCode, abuse.isp, abuse.totalReports, abuse.isTor. Cached look-ups are reused.',
    needs: ['ip'],
    as: 'abuse',
    params: [],
    async run(ctx) {
      const r = await lazy('abuseipdb').lookup(ctx.ip);
      if (r.refused) return { skipped: r.refused };
      return { ...r.check, cached: r.cached };
    },
  },
  'abuse.report': {
    label: 'Report the IP to AbuseIPDB',
    help: 'Public report. Categories "auto" = from the alert\'s rule. Never sends private / Cloudflare / trusted addresses; once per address per 15 minutes.',
    needs: ['ip'],
    params: [
      { key: 'categories', label: 'Categories (numbers, comma list — or "auto")', type: 'text', placeholder: 'auto' },
      { key: 'comment', label: 'Comment (public — no personal data)', type: 'template', placeholder: '{{ruleTitle}}: {{message}}' },
    ],
    async run(ctx, p, env) {
      const abuse = lazy('abuseipdb');
      const cats = !p.categories || p.categories === 'auto' ? abuse.suggestCategories([ctx.rule].filter(Boolean)) : String(p.categories).split(',').map(Number);
      if (!cats.length) throw httpError(400, 'No categories — this rule has no automatic ones; list them.');
      const comment = render(p.comment || '{{ruleTitle}}: {{message}}', ctx);
      if (env.dryRun) return { wouldDo: `report ${ctx.ip} (categories ${cats.join(',')}): "${comment.slice(0, 120)}"` };
      const r = await abuse.report({ ip: ctx.ip, categories: cats, comment, by: env.by, auto: true });
      return { score: r.score, categories: cats };
    },
  },
  'block.ip': {
    label: 'Block the IP',
    help: 'Same safety rails as a person: never Cloudflare / private / trusted addresses, never one someone signed in from in the last 24 h. Counts towards SOC_AUTO_BLOCK_MAX_PER_HOUR.',
    needs: ['ip'],
    params: [
      { key: 'targets', label: 'Where', type: 'select', options: [['both', 'App block list + server firewall'], ['app', 'App block list only'], ['ufw', 'Server firewall (UFW) only']], default: 'both' },
      { key: 'hours', label: 'Hours (0 = until unblocked)', type: 'number', min: 0, max: 8760, default: 24 },
      { key: 'reason', label: 'Reason', type: 'template', placeholder: 'Automation: {{ruleTitle}}' },
    ],
    async run(ctx, p, env) {
      const response = lazy('response');
      const why = await response.whyNot(ctx.ip);
      if (why) throw httpError(400, why);
      const targets = p.targets === 'app' || p.targets === 'ufw' ? [p.targets] : ['app', 'ufw'];
      const hours = Math.max(0, Math.min(Number(p.hours ?? 24) || 0, 8760));
      const reason = render(p.reason || `Automation: ${env.workflow.name}`, ctx);
      const active = await store.actions().findOne({ ip: ctx.ip, kind: 'block', active: true, $or: [{ expiresAt: null }, { expiresAt: { $gt: new Date() } }] });
      if (active) return { skipped: `${ctx.ip} is already blocked` };
      const lastHour = await store.actions().countDocuments({ kind: 'block', auto: true, 'okTargets.0': { $exists: true }, t: { $gte: new Date(Date.now() - 3600_000) } });
      if (lastHour >= config.soc.autoBlockMaxPerHour) throw httpError(429, `Automatic block limit reached (${lastHour} this hour, SOC_AUTO_BLOCK_MAX_PER_HOUR=${config.soc.autoBlockMaxPerHour}).`);
      if (env.dryRun) return { wouldDo: `block ${ctx.ip} in ${targets.join(' + ')} for ${hours || 'unlimited'} h ("${reason}")` };
      const a = await response.block({ ip: ctx.ip, targets, hours, reason, by: env.by, auto: true, rule: ctx.rule, alertId: ctx.alertId, incidentId: ctx.incidentId });
      return { blocked: a.okTargets, hours };
    },
  },
  'incident.open': {
    label: 'Open an incident',
    help: 'Opens a new incident (with the alert, if there is one). Later steps can use incidentId / incident.number.',
    as: 'incident',
    params: [
      { key: 'title', label: 'Title', type: 'template', placeholder: '{{title}} — {{entity}}' },
      { key: 'severity', label: 'Severity', type: 'select', options: SEVERITIES.map((s) => [s, s]), default: 'medium' },
    ],
    async run(ctx, p, env) {
      const title = render(p.title || '{{title}}', ctx) || `Opened by automation ${env.workflow.name}`;
      if (env.dryRun) return { wouldDo: `open incident "${title}" (${p.severity || 'medium'})` };
      const inc = await lazy('incidents').create({ title, severity: p.severity || 'medium', alertIds: ctx.alertId ? [String(ctx.alertId)] : [], entity: ctx.entityKind ? { kind: ctx.entityKind, value: ctx.entity } : undefined }, env.by);
      ctx.incidentId = inc._id; // later steps act on THIS incident
      return { number: inc.number, id: String(inc._id) };
    },
  },
  'incident.note': {
    label: 'Add a note to the incident',
    needs: ['incidentId'],
    params: [{ key: 'text', label: 'Note', type: 'template', placeholder: 'AbuseIPDB score {{abuse.score}}% ({{abuse.countryCode}}, {{abuse.isp}})' }],
    async run(ctx, p, env) {
      const text = render(p.text, ctx);
      if (!text.trim()) throw httpError(400, 'The note came out empty.');
      if (env.dryRun) return { wouldDo: `note on the incident: "${text.slice(0, 160)}"` };
      await lazy('incidents').addNote(String(ctx.incidentId), text, env.by);
      return { text };
    },
  },
  'incident.status': {
    label: 'Change the incident status',
    needs: ['incidentId'],
    params: [
      { key: 'status', label: 'Status', type: 'select', options: [['investigating', 'Investigating'], ['resolved', 'Resolved'], ['false_positive', 'False positive']], default: 'investigating' },
      { key: 'note', label: 'Why (shown in the timeline)', type: 'template', placeholder: 'Handled by automation' },
    ],
    async run(ctx, p, env) {
      if (env.dryRun) return { wouldDo: `set the incident to ${p.status}` };
      await lazy('incidents').update(String(ctx.incidentId), { status: p.status, note: render(p.note, ctx) || undefined }, env.by);
      return { status: p.status };
    },
  },
  'incident.assign': {
    label: 'Assign the incident',
    needs: ['incidentId'],
    params: [{ key: 'assignee', label: 'Behemoth user name', type: 'text', placeholder: 'alice' }],
    async run(ctx, p, env) {
      if (env.dryRun) return { wouldDo: `assign the incident to ${p.assignee || 'nobody'}` };
      await lazy('incidents').update(String(ctx.incidentId), { assignee: p.assignee || null }, env.by);
      return { assignee: p.assignee || null };
    },
  },
  'incident.playbook': {
    label: 'Add a playbook to the incident',
    needs: ['incidentId'],
    params: [{ key: 'playbookId', label: 'Playbook', type: 'playbook' }],
    async run(ctx, p, env) {
      if (!p.playbookId) throw httpError(400, 'Pick a playbook.');
      if (env.dryRun) return { wouldDo: `add playbook ${p.playbookId} to the incident` };
      const added = await lazy('playbooks').attach(String(ctx.incidentId), p.playbookId, env.by);
      return { added };
    },
  },
  'alert.status': {
    label: 'Acknowledge / close the alert',
    needs: ['alertId'],
    params: [
      { key: 'status', label: 'Status', type: 'select', options: [['acknowledged', 'Acknowledged'], ['closed', 'Closed']], default: 'acknowledged' },
      { key: 'reason', label: 'Reason (when closing)', type: 'template', placeholder: 'Handled by automation' },
    ],
    async run(ctx, p, env) {
      if (env.dryRun) return { wouldDo: `mark the alert ${p.status}` };
      await lazy('alerts').setStatus([String(ctx.alertId)], { status: p.status, reason: render(p.reason, ctx) }, env.by);
      return { status: p.status };
    },
  },
  'vuln.scan': {
    label: 'Start a vulnerability scan',
    help: 'Starts it and moves on (the scan takes a minute or two). Skipped when one is already running.',
    params: [],
    async run(_ctx, _p, env) {
      const vuln = lazy('vuln');
      if (vuln.isRunning()) return { skipped: 'a scan is already running' };
      if (env.dryRun) return { wouldDo: 'start a vulnerability scan' };
      vuln.scan({ by: env.by, trigger: 'workflow' }).catch(() => {});
      return { started: true };
    },
  },
  notify: {
    label: 'Show a console notification',
    help: 'A toast on everyone\'s console desktop (the same place new high / critical alerts appear).',
    params: [
      { key: 'title', label: 'Title', type: 'template', placeholder: 'Blocked {{ip}}' },
      { key: 'message', label: 'Message', type: 'template', placeholder: 'AbuseIPDB {{abuse.score}}% — {{ruleTitle}}' },
      { key: 'severity', label: 'Colour', type: 'select', options: [['medium', 'Normal'], ['high', 'Important'], ['critical', 'Critical']], default: 'medium' },
    ],
    async run(ctx, p, env) {
      const title = render(p.title, ctx) || env.workflow.name;
      const message = render(p.message, ctx);
      if (env.dryRun) return { wouldDo: `notify "${title}: ${message.slice(0, 120)}"` };
      await notifications().insertOne({ t: new Date(), kind: 'workflow', workflowId: env.workflow._id, title: title.slice(0, 200), message: message.slice(0, 500), severity: ['high', 'critical'].includes(p.severity) ? p.severity : 'medium', incidentId: ctx.incidentId || null });
      return { title };
    },
  },
};

const notifications = () => store.getClientDb().collection('socNotifications');

/** The catalogue as the browser needs it (no functions). */
function describe() {
  return {
    triggers: Object.fromEntries(Object.entries(TRIGGERS).map(([k, t]) => [k, { label: t.label, help: t.help, fields: t.fields, config: t.config || [] }])),
    ops: Object.fromEntries(Object.entries(OPS).map(([k, o]) => [k, o.label])),
    actions: Object.fromEntries(Object.entries(ACTIONS).map(([k, a]) => [k, { label: a.label, help: a.help || '', needs: a.needs || [], as: a.as || null, params: a.params }])),
    rules: Object.values(RULE_BY_ID).map((r) => ({ id: r.id, title: r.title })),
    severities: SEVERITIES,
  };
}

module.exports = { TRIGGERS, OPS, ACTIONS, evaluate, render, pick, describe, notifications };
