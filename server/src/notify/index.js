/**
 * =============================================================================
 * notify/index.js — Notifications: who hears about what, and how
 * =============================================================================
 * Behemoth's apps already announce what happens on one in-process bus
 * (soc/bus.js). This module LISTENS to it and turns the events people care
 * about into messages on their CHANNELS (notify/channels.js: email, Slack,
 * Teams, Discord, Telegram, ntfy, Pushover, SMS, signed webhook).
 *
 * MongoDB:
 *   notifyChannels  { name, type, config (secret fields SEALED), owner
 *                     (null = shared — admins manage it; a username = that
 *                     person's own), enabled, lastTest, createdBy/At }
 *   notifyRules     { name, events: [event ids | '*'], minSeverity,
 *                     channels: [channel ids], delivery: instant | daily |
 *                     weekly, owner, enabled }
 *   notifyOutbox    { channelId, ruleId, msg, status: pending | sent |
 *                     failed | digest, attempts, nextAt, lastError,
 *                     createdAt, sentAt } — kept 30 days
 *   behemothSettings { _id: 'notify', smtp: { host, port, secure, user,
 *                     pass (SEALED), from }, quiet: { on, start, end },
 *                     dedupeMinutes, digestHour, digestWeekday }
 *
 * NOT NOISY:
 *   - the same thing (event + what it's about, e.g. the alert's rule + IP,
 *     the monitor) goes to a channel at most once per dedupeMinutes;
 *   - at most RATE_MAX messages per channel per RATE_WINDOW_MS — the rest
 *     are counted and the next message says how many were held back;
 *   - QUIET HOURS (server time): anything below critical waits until they
 *     end (critical always goes straight through);
 *   - a rule can deliver a DAILY or WEEKLY DIGEST instead (one message with
 *     everything, at digestHour — weekly on digestWeekday).
 * Delivery: an outbox, tried at once, then after 30 s, 2 min, 10 min and
 * 1 h; after that "failed" (shown in Settings → Notifications → Recent).
 *
 * Events also come from places that had no bus event before: a deploy /
 * job finishing (services/ops.js, agents/index.js → 'ops.run.done'), a
 * sign-in from a new address (routes/auth.js → 'login.new_ip'), and agents
 * going offline / coming back (checked here every minute).
 * =============================================================================
 */

const { ObjectId } = require('mongodb');
const config = require('../config/env');
const db = require('../config/db');
const secretBox = require('../utils/secretBox');
const log = require('../utils/logger')('notify');
const { TYPES, personalSafe } = require('./channels');

const col = (n) => db.getClient().db().collection(n);
const channelsCol = () => col('notifyChannels');
const rulesCol = () => col('notifyRules');
const outbox = () => col('notifyOutbox');
const settingsCol = () => col('behemothSettings');
const httpError = (status, message, code) => Object.assign(new Error(message), { status, code });

const SEVERITIES = ['info', 'low', 'medium', 'high', 'critical'];
const RETRY = [30_000, 120_000, 600_000, 3_600_000];
const RATE_MAX = 30;
const RATE_WINDOW_MS = 10 * 60_000;
const MAX_CHANNELS = 50;
const MAX_RULES = 100;

// -----------------------------------------------------------------------------
// What can be notified (bus event → a message)
// -----------------------------------------------------------------------------
/**
 * id → { label, from: the bus type(s), build(ctx) → { title, text, severity,
 * key (what it's about, for de-duplication) } }.
 */
const EVENTS = {
  alert: {
    label: 'Security alert (new)',
    from: ['alert.new'],
    build: (c) => ({ title: `${c.ruleTitle || c.title}${c.entity ? ` — ${c.entity}` : ''}`, text: c.message || '', severity: c.severity || 'medium', key: `${c.rule}:${c.entity || ''}` }),
  },
  incident: {
    label: 'Incident opened',
    from: ['incident.opened'],
    build: (c) => ({ title: `Incident${c.number ? ` INC-${c.number}` : ''}: ${c.title}`, text: c.entity ? `About ${c.entity}` : '', severity: c.severity || 'high', key: c.incidentId }),
  },
  'uptime.down': {
    label: 'Site / monitor down',
    from: ['uptime.down'],
    build: (c) => ({ title: `${c.monitor} is DOWN`, text: c.error || c.message || '', severity: 'high', key: c.monitor }),
  },
  'uptime.up': {
    label: 'Site / monitor back up',
    from: ['uptime.up'],
    build: (c) => ({ title: `${c.monitor} is back up`, text: c.message || '', severity: 'info', key: c.monitor }),
  },
  'uptime.expiring': {
    label: 'Certificate / domain expiring',
    from: ['uptime.expiring'],
    build: (c) => ({ title: c.message || `${c.monitor}: expiring soon`, text: '', severity: c.severity || 'medium', key: `${c.monitor}:${c.kind || ''}` }),
  },
  deploy: {
    label: 'Deploy / job finished',
    from: ['ops.run.done'],
    build: (c) => ({ title: `${c.job || c.kind} ${c.status === 'success' ? 'finished' : 'FAILED'}`, text: [c.by && `Started by ${c.by}`, c.health && `Health check: ${c.health}`].filter(Boolean).join(' · '), severity: c.status === 'success' ? 'info' : 'high', key: c.runId }),
  },
  vuln: {
    label: 'Vulnerability scan / updates needed',
    from: ['vuln.scan.done'],
    build: (c) => ({ title: c.newHigh ? `${c.newHigh} new high-risk finding(s) — updates needed` : 'Vulnerability scan finished', text: ['critical', 'high', 'medium', 'low'].filter((k) => c[k]).map((k) => `${c[k]} ${k}`).join(', '), severity: c.newHigh ? 'high' : 'info', key: 'vuln' }),
  },
  'agent.offline': {
    label: 'Agent offline',
    from: ['agent.offline'],
    build: (c) => ({ title: `Agent on ${c.name} is OFFLINE`, text: c.lastSeen ? `Last seen ${new Date(c.lastSeen).toISOString()}` : '', severity: 'high', key: c.agentId }),
  },
  'agent.online': {
    label: 'Agent back online',
    from: ['agent.online'],
    build: (c) => ({ title: `Agent on ${c.name} is back online`, text: '', severity: 'info', key: c.agentId }),
  },
  'backup.failed': {
    label: 'Backup failed',
    from: ['backup.failed'],
    build: (c) => ({ title: `Backup "${c.job}" FAILED${c.op && c.op !== 'backup' ? ` (${c.op})` : ''}`, text: c.error || '', severity: 'high', key: `${c.jobId}:${c.op}` }),
  },
  'backup.done': {
    label: 'Backup finished',
    from: ['backup.done', 'backup.restored'],
    build: (c, type) => ({ title: type === 'backup.restored' ? `Restore from "${c.job}" finished` : `Backup "${c.job}" finished`, text: c.result?.added != null ? `${Math.round(c.result.added / 1024)} KB new · snapshot ${c.result.snapshot}${c.result.partial ? ' · some files could not be read' : ''}` : '', severity: type === 'backup.restored' ? 'medium' : 'info', key: c.runId }),
  },
  'backup.test': {
    label: 'Monthly test restore',
    from: ['backup.test'],
    build: (c) => ({ title: c.status === 'success' ? `Test restore of "${c.job}" passed` : `Test restore of "${c.job}" FAILED`, text: c.status === 'success' ? `${c.result?.files ?? '?'} files restored, ${(c.result?.dumps || []).length} database dump(s) verified` : c.error || '', severity: c.status === 'success' ? 'info' : 'high', key: c.runId }),
  },
  maintenance: {
    label: 'Maintenance started / ended',
    from: ['maintenance.start', 'maintenance.end'],
    build: (c, type) => ({ title: `Maintenance ${type === 'maintenance.start' ? 'started' : 'ended'}: ${c.title}`, text: c.notice || c.affects || '', severity: 'info', key: `${type}:${c.title}` }),
  },
  'login.new_ip': {
    label: 'Sign-in from a new address',
    from: ['login.new_ip'],
    build: (c) => ({ title: `${c.user} signed in from a new address`, text: `${c.ip}${c.userAgent ? ` — ${c.userAgent}` : ''}`, severity: 'medium', key: `${c.user}:${c.ip}` }),
  },
  block: {
    label: 'Address blocked',
    from: ['block.created'],
    build: (c) => ({ title: `Blocked ${c.ip}${c.hours ? ` for ${c.hours} h` : ''}`, text: [c.reason, c.auto ? 'automatic' : c.by && `by ${c.by}`].filter(Boolean).join(' · '), severity: 'low', key: c.ip }),
  },
  // Custom apps (.bhm, Phase 19) — their own messages through the bridge (bhm/bridge.js notify.send).
  app: {
    label: 'Custom apps (their own notifications)',
    from: [],
    build: (c) => ({ title: `${c.app}: ${c.title}`, text: c.text || '', severity: c.severity || 'info', key: `${c.appId}:${c.title}` }),
  },
  test: {
    label: 'Test messages',
    from: [],
    hidden: true,
    build: (c) => ({ title: c.title || 'Test from Behemoth', text: c.text || 'If you can read this, the channel works.', severity: 'info', key: `test:${Date.now()}` }),
  },
};
const EVENT_OF_BUS = {};
for (const [id, e] of Object.entries(EVENTS)) for (const t of e.from) EVENT_OF_BUS[t] = id;

// -----------------------------------------------------------------------------
// Settings (shared email server, quiet hours, de-duplication, digests)
// -----------------------------------------------------------------------------
const DEFAULT_SETTINGS = { smtp: null, quiet: { on: false, start: '22:00', end: '07:00' }, dedupeMinutes: 30, digestHour: 8, digestWeekday: 1 };
let settingsCache = null;

async function settings() {
  if (settingsCache) return settingsCache;
  const doc = await settingsCol().findOne({ _id: 'notify' });
  settingsCache = { ...DEFAULT_SETTINGS, ...(doc || {}) };
  return settingsCache;
}

const HHMM = /^([01]\d|2[0-3]):[0-5]\d$/;
async function setSettings(b, by) {
  const cur = await settings();
  const next = { ...cur };
  if (b.smtp !== undefined) {
    if (!b.smtp || !b.smtp.host) next.smtp = null;
    else {
      const c = TYPES.email.check({ ...b.smtp, to: 'check@example.com' });
      next.smtp = { host: c.host, port: c.port, secure: c.secure, user: c.user, from: c.from, pass: b.smtp.pass ? secretBox.seal(String(b.smtp.pass)) : cur.smtp?.pass || null };
    }
  }
  if (b.quiet) {
    if (!HHMM.test(b.quiet.start || '') || !HHMM.test(b.quiet.end || '')) throw httpError(400, 'Quiet hours: times like 22:00 and 07:00.');
    next.quiet = { on: Boolean(b.quiet.on), start: b.quiet.start, end: b.quiet.end };
  }
  if (b.dedupeMinutes !== undefined) {
    const d = Math.round(Number(b.dedupeMinutes));
    if (!(d >= 0 && d <= 1440)) throw httpError(400, 'Repeat limit: 0–1440 minutes.');
    next.dedupeMinutes = d;
  }
  if (b.digestHour !== undefined) {
    const h = Math.round(Number(b.digestHour));
    if (!(h >= 0 && h <= 23)) throw httpError(400, 'Digest hour: 0–23.');
    next.digestHour = h;
  }
  if (b.digestWeekday !== undefined) {
    const w = Math.round(Number(b.digestWeekday));
    if (!(w >= 0 && w <= 6)) throw httpError(400, 'Digest day: 0 (Sunday) – 6.');
    next.digestWeekday = w;
  }
  const { _id, ...save } = next; // eslint-disable-line no-unused-vars
  await settingsCol().updateOne({ _id: 'notify' }, { $set: { ...save, updatedBy: by, updatedAt: new Date() } }, { upsert: true });
  settingsCache = null;
  return publicSettings(await settings());
}

const publicSettings = (s) => ({ smtp: s.smtp ? { host: s.smtp.host, port: s.smtp.port, secure: s.smtp.secure, user: s.smtp.user, from: s.smtp.from, passSet: Boolean(s.smtp.pass) } : null, quiet: s.quiet, dedupeMinutes: s.dedupeMinutes, digestHour: s.digestHour, digestWeekday: s.digestWeekday });

/** The shared SMTP server with its password opened (server-side only). */
async function smtpOpen() {
  const s = (await settings()).smtp;
  return s ? { ...s, pass: s.pass ? secretBox.open(s.pass) : undefined } : null;
}

// -----------------------------------------------------------------------------
// Channels
// -----------------------------------------------------------------------------
const oid = (id) => {
  if (!ObjectId.isValid(String(id))) throw httpError(404, 'Not found.');
  return new ObjectId(String(id));
};
const isAdmin = (user) => user?.role === 'admin';

/** May this person see / change this channel or rule? (shared = admins; personal = its owner) */
function mayEdit(doc, user) {
  return doc.owner ? doc.owner === user.username : isAdmin(user);
}

/** Split a checked config into plain fields and SEALED secret fields. */
function seal(type, clean, old) {
  const out = { plain: {}, sealed: { ...(old?.sealed || {}) } };
  const secretKeys = new Set(TYPES[type].fields.filter((f) => f.secret).map((f) => f.key));
  if (type === 'webhook') secretKeys.add('secret');
  for (const [k, v] of Object.entries(clean)) {
    if (secretKeys.has(k)) {
      if (v) out.sealed[k] = secretBox.seal(String(v));
    } else out.plain[k] = v;
  }
  return out;
}

/** A channel's config with its secrets opened (server-side only, to send). */
function openConfig(ch) {
  const c = { ...(ch.config?.plain || {}) };
  for (const [k, v] of Object.entries(ch.config?.sealed || {})) c[k] = secretBox.open(v);
  return c;
}

/** What the browser sees: plain fields, and only "set" for each secret. */
function publicChannel(ch) {
  return {
    id: String(ch._id),
    name: ch.name,
    type: ch.type,
    typeLabel: TYPES[ch.type]?.label || ch.type,
    owner: ch.owner || null,
    enabled: ch.enabled !== false,
    config: ch.config?.plain || {},
    secretsSet: Object.keys(ch.config?.sealed || {}),
    lastTest: ch.lastTest || null,
    createdBy: ch.createdBy,
    createdAt: ch.createdAt,
  };
}

async function checkChannel(b, user, old) {
  const type = String(b.type || old?.type || '');
  if (!TYPES[type]) throw httpError(400, 'Pick a channel type.');
  const name = String(b.name || '').trim().slice(0, 60);
  if (!name) throw httpError(400, 'Give the channel a name.');
  const personal = old ? Boolean(old.owner) : !isAdmin(user) || Boolean(b.personal);
  // Secrets left empty on an edit → keep the stored ones (check with them filled in).
  const given = { ...(b.config || {}) };
  if (old) for (const k of Object.keys(old.config?.sealed || {})) if (!given[k]) given[k] = secretBox.open(old.config.sealed[k]);
  const clean = TYPES[type].check(given, { personal });
  if (personal) await personalSafe(type, clean);
  return { type, name, personal, clean };
}

async function createChannel(b, user) {
  const { type, name, personal, clean } = await checkChannel(b, user);
  const owner = personal ? user.username : null;
  if ((await channelsCol().countDocuments({ owner })) >= MAX_CHANNELS) throw httpError(400, `At most ${MAX_CHANNELS} channels.`);
  const doc = { name, type, owner, enabled: b.enabled !== false, config: seal(type, clean), createdBy: user.username, createdAt: new Date() };
  const r = await channelsCol().insertOne(doc);
  // A webhook made without a secret: show the one we made, ONCE.
  const shown = type === 'webhook' && !b.config?.secret ? { secret: clean.secret } : {};
  return { ...publicChannel({ ...doc, _id: r.insertedId }), ...shown };
}

async function updateChannel(id, b, user) {
  const old = await channelsCol().findOne({ _id: oid(id) });
  if (!old || !mayEdit(old, user)) throw httpError(404, 'Channel not found.');
  const { name, clean } = await checkChannel({ ...b, type: old.type }, user, old);
  const set = { name, enabled: b.enabled !== false, config: seal(old.type, clean, old), updatedBy: user.username, updatedAt: new Date() };
  await channelsCol().updateOne({ _id: old._id }, { $set: set });
  return publicChannel({ ...old, ...set });
}

async function removeChannel(id, user) {
  const old = await channelsCol().findOne({ _id: oid(id) });
  if (!old || !mayEdit(old, user)) throw httpError(404, 'Channel not found.');
  await channelsCol().deleteOne({ _id: old._id });
  await rulesCol().updateMany({}, { $pull: { channels: String(old._id) } });
  await outbox().updateMany({ channelId: String(old._id), status: { $in: ['pending', 'digest'] } }, { $set: { status: 'failed', lastError: 'the channel was removed' } });
  return { name: old.name };
}

/** Send a test message now (not queued) → { ok, error }. */
async function testChannel(id, user) {
  const ch = await channelsCol().findOne({ _id: oid(id) });
  if (!ch || !mayEdit(ch, user)) throw httpError(404, 'Channel not found.');
  const msg = message('test', { title: `Test from Behemoth (${ch.name})`, text: `Sent by ${user.username}. If you can read this, the channel works.` });
  const r = await deliver(ch, msg);
  await channelsCol().updateOne({ _id: ch._id }, { $set: { lastTest: { at: new Date(), ok: r.ok, error: r.error || null } } });
  return { name: ch.name, ...r };
}

// -----------------------------------------------------------------------------
// Rules
// -----------------------------------------------------------------------------
async function checkRule(b, user, old) {
  const name = String(b.name || '').trim().slice(0, 60);
  if (!name) throw httpError(400, 'Give the rule a name.');
  const events = Array.isArray(b.events) ? [...new Set(b.events.map(String))] : [];
  if (!events.length) throw httpError(400, 'Pick at least one thing to be told about.');
  if (events.some((e) => e !== '*' && (!EVENTS[e] || EVENTS[e].hidden))) throw httpError(400, 'Unknown event.');
  const minSeverity = SEVERITIES.includes(b.minSeverity) ? b.minSeverity : 'info';
  const delivery = ['instant', 'daily', 'weekly'].includes(b.delivery) ? b.delivery : 'instant';
  const owner = old ? old.owner || null : isAdmin(user) && !b.personal ? null : user.username;
  const ids = [...new Set((Array.isArray(b.channels) ? b.channels : []).map(String))];
  if (!ids.length) throw httpError(400, 'Pick at least one channel.');
  // A shared rule uses shared channels; a personal one, its owner's own.
  const found = await channelsCol()
    .find({ _id: { $in: ids.filter((x) => ObjectId.isValid(x)).map((x) => new ObjectId(x)) }, owner })
    .project({ _id: 1 })
    .toArray();
  if (found.length !== ids.length) throw httpError(400, owner ? 'A personal rule can only use your own channels.' : 'A shared rule can only use shared channels.');
  return { name, events, minSeverity, delivery, owner, channels: ids, enabled: b.enabled !== false };
}

async function createRule(b, user) {
  const doc = await checkRule(b, user);
  if ((await rulesCol().countDocuments({ owner: doc.owner })) >= MAX_RULES) throw httpError(400, `At most ${MAX_RULES} rules.`);
  const r = await rulesCol().insertOne({ ...doc, createdBy: user.username, createdAt: new Date() });
  return { id: String(r.insertedId), ...doc };
}

async function updateRule(id, b, user) {
  const old = await rulesCol().findOne({ _id: oid(id) });
  if (!old || !mayEdit(old, user)) throw httpError(404, 'Rule not found.');
  const doc = await checkRule(b, user, old);
  await rulesCol().updateOne({ _id: old._id }, { $set: { ...doc, updatedBy: user.username, updatedAt: new Date() } });
  return { id: String(old._id), ...doc };
}

async function removeRule(id, user) {
  const old = await rulesCol().findOne({ _id: oid(id) });
  if (!old || !mayEdit(old, user)) throw httpError(404, 'Rule not found.');
  await rulesCol().deleteOne({ _id: old._id });
  return { name: old.name };
}

// -----------------------------------------------------------------------------
// From an event to messages in the outbox
// -----------------------------------------------------------------------------
const link = () => config.origins?.[0] || null;

/** A message for this event. */
function message(event, ctx = {}, busType) {
  const b = EVENTS[event].build(ctx, busType);
  const severity = SEVERITIES.includes(b.severity) ? b.severity : 'info';
  return { event, title: String(b.title || EVENTS[event].label).slice(0, 200), text: String(b.text || '').slice(0, 1000), severity, at: new Date().toISOString(), link: link(), key: `${event}:${b.key ?? ''}` };
}

/** "22:00"–"07:00" (server time) — is now inside, and when does it end? */
function quietUntil(q, now = new Date()) {
  if (!q?.on) return null;
  const toMin = (s) => Number(s.slice(0, 2)) * 60 + Number(s.slice(3));
  const [a, b] = [toMin(q.start), toMin(q.end)];
  const m = now.getHours() * 60 + now.getMinutes();
  const inside = a <= b ? m >= a && m < b : m >= a || m < b;
  if (!inside) return null;
  const end = new Date(now);
  end.setHours(Math.floor(b / 60), b % 60, 0, 0);
  if (end <= now) end.setDate(end.getDate() + 1);
  return end;
}

// In-memory (one Behemoth process): recent keys per channel, and the rate window.
const recentKeys = new Map(); // `${channelId}|${key}` → time
const rate = new Map(); // channelId → { times: [], held: n }

/** Queue a message for every rule that wants it. → number queued. */
async function dispatch(msg) {
  const rules = await rulesCol()
    .find({ enabled: { $ne: false }, events: { $in: [msg.event, '*'] } })
    .toArray();
  if (!rules.length) return 0;
  const s = await settings();
  const now = new Date();
  const dedupeMs = s.dedupeMinutes * 60_000;
  let n = 0;
  for (const rule of rules) {
    if (SEVERITIES.indexOf(msg.severity) < SEVERITIES.indexOf(rule.minSeverity || 'info')) continue;
    for (const channelId of rule.channels || []) {
      const dk = `${channelId}|${msg.key}`;
      if (dedupeMs && msg.event !== 'test' && now - (recentKeys.get(dk) || 0) < dedupeMs) continue;
      recentKeys.set(dk, now.getTime());
      if (rule.delivery === 'daily' || rule.delivery === 'weekly') {
        await outbox().insertOne({ channelId, ruleId: String(rule._id), msg, status: 'digest', delivery: rule.delivery, createdAt: now });
      } else {
        // Quiet hours: below critical waits until they end.
        const until = msg.severity === 'critical' ? null : quietUntil(s.quiet, now);
        const r = await outbox().insertOne({ channelId, ruleId: String(rule._id), msg, status: 'pending', attempts: 0, nextAt: until || now, createdAt: now, ...(until ? { quietUntil: until } : {}) });
        if (!until) attempt(r.insertedId).catch((err) => log.warn(`Notify: ${err.message}`));
      }
      n += 1;
    }
  }
  // Forget old de-duplication keys.
  if (recentKeys.size > 5000) for (const [k, t] of recentKeys) if (now - t > dedupeMs) recentKeys.delete(k);
  return n;
}

/** A bus event → (maybe) notifications. Never throws. */
async function onBus({ type, ctx }) {
  const event = EVENT_OF_BUS[type];
  if (!event) return;
  try {
    await dispatch(message(event, ctx, type));
  } catch (err) {
    log.warn(`Notify ${type}: ${err.message}`);
  }
}

// -----------------------------------------------------------------------------
// Sending
// -----------------------------------------------------------------------------
async function deliver(ch, msg) {
  const type = TYPES[ch.type];
  if (!type) return { ok: false, error: `unknown channel type ${ch.type}` };
  const cfg = openConfig(ch);
  // Personal channels: the address is re-checked at every send (DNS can change).
  if (ch.owner) {
    try {
      await personalSafe(ch.type, cfg);
    } catch (err) {
      return { ok: false, error: err.message };
    }
  }
  return type.send(cfg, msg, { smtp: ch.type === 'email' ? await smtpOpen() : null });
}

/** One try at one outbox row (leased first, so it's never sent twice). */
async function attempt(id) {
  const now = new Date();
  const row = await outbox().findOneAndUpdate({ _id: id, status: 'pending', nextAt: { $lte: now } }, { $set: { nextAt: new Date(now.getTime() + 60_000) } }, { returnDocument: 'after' });
  if (!row) return;
  const ch = ObjectId.isValid(row.channelId) ? await channelsCol().findOne({ _id: new ObjectId(row.channelId) }) : null;
  if (!ch || ch.enabled === false) {
    await outbox().updateOne({ _id: row._id }, { $set: { status: 'failed', lastError: ch ? 'the channel is switched off' : 'the channel was removed' } });
    return;
  }
  // Rate limit per channel: over the cap → hold it back, and say so next time.
  const r = rate.get(row.channelId) || { times: [], held: 0 };
  r.times = r.times.filter((t) => now - t < RATE_WINDOW_MS);
  if (r.times.length >= RATE_MAX && row.msg.event !== 'test') {
    r.held += 1;
    rate.set(row.channelId, r);
    await outbox().updateOne({ _id: row._id }, { $set: { status: 'failed', lastError: `held back: more than ${RATE_MAX} messages in ${RATE_WINDOW_MS / 60_000} minutes` } });
    return;
  }
  const msg = r.held ? { ...row.msg, text: `${row.msg.text}${row.msg.text ? '\n' : ''}(+${r.held} more notification(s) held back — too many at once; see Settings → Notifications → Recent)` } : row.msg;
  const res = await deliver(ch, msg);
  const attempts = (row.attempts || 0) + 1;
  if (res.ok) {
    r.times.push(now.getTime());
    r.held = 0;
    rate.set(row.channelId, r);
    await outbox().updateOne({ _id: row._id }, { $set: { status: 'sent', attempts, sentAt: new Date(), lastError: null } });
    return;
  }
  const last = attempts > RETRY.length;
  await outbox().updateOne({ _id: row._id }, { $set: { status: last ? 'failed' : 'pending', attempts, lastError: res.error || 'failed', nextAt: last ? null : new Date(Date.now() + RETRY[attempts - 1]) } });
  log.warn(`Notification to ${ch.name} (${ch.type}) failed, try ${attempts}: ${res.error}${last ? ' — giving up' : ''}`);
}

/** Digests that are due: one message per channel with everything waiting. */
async function sendDigests(now = new Date()) {
  const s = await settings();
  if (now.getHours() !== s.digestHour) return;
  const kinds = ['daily', ...(now.getDay() === s.digestWeekday ? ['weekly'] : [])];
  // Once per hour: rows from before this hour.
  const cutoff = new Date(now);
  cutoff.setMinutes(0, 0, 0);
  const rows = await outbox()
    .find({ status: 'digest', delivery: { $in: kinds }, createdAt: { $lt: cutoff } })
    .sort({ createdAt: 1 })
    .toArray();
  const byChannel = new Map();
  for (const row of rows) byChannel.set(`${row.channelId}|${row.delivery}`, [...(byChannel.get(`${row.channelId}|${row.delivery}`) || []), row]);
  for (const [k, list] of byChannel) {
    const [channelId, delivery] = k.split('|');
    const worst = list.reduce((w, r) => (SEVERITIES.indexOf(r.msg.severity) > SEVERITIES.indexOf(w) ? r.msg.severity : w), 'info');
    const msg = {
      event: 'digest',
      title: `Behemoth ${delivery} digest: ${list.length} notification${list.length === 1 ? '' : 's'}`,
      text: list
        .slice(0, 100)
        .map((r) => `• ${new Date(r.createdAt).toLocaleString()} — ${r.msg.title}`)
        .join('\n') + (list.length > 100 ? `\n…and ${list.length - 100} more` : ''),
      severity: worst,
      at: now.toISOString(),
      link: link(),
      key: `digest:${Date.now()}`,
    };
    const ins = await outbox().insertOne({ channelId, ruleId: null, msg, status: 'pending', attempts: 0, nextAt: now, createdAt: now });
    await outbox().updateMany({ _id: { $in: list.map((r) => r._id) } }, { $set: { status: 'sent', sentAt: now, inDigest: String(ins.insertedId) } });
    await attempt(ins.insertedId);
  }
}

// -----------------------------------------------------------------------------
// Agents going offline / coming back (they have no bus event of their own)
// -----------------------------------------------------------------------------
const agentState = new Map(); // agentId → online?
async function watchAgents() {
  let list = [];
  try {
    list = await require('../agents').list();
  } catch {
    return;
  }
  const bus = require('../soc/bus');
  for (const a of list) {
    const was = agentState.get(a.id);
    agentState.set(a.id, a.online);
    // The first look only learns the state (no "online" storm at start-up).
    if (was === undefined || was === a.online) continue;
    bus.publish(a.online ? 'agent.online' : 'agent.offline', { agentId: a.id, name: a.name, lastSeen: a.lastSeen });
  }
}

/** Every 15 s: due messages; every minute: agents + digests. */
let ticks = 0;
async function tick() {
  const due = await outbox()
    .find({ status: 'pending', nextAt: { $lte: new Date() } }, { projection: { _id: 1 } })
    .limit(50)
    .toArray();
  for (const d of due) await attempt(d._id);
  ticks += 1;
  if (ticks % 4 === 0) {
    await watchAgents();
    await sendDigests();
  }
}

// -----------------------------------------------------------------------------
// What the Settings app shows
// -----------------------------------------------------------------------------
async function overview(user) {
  const admin = isAdmin(user);
  const vis = admin ? { $or: [{ owner: null }, { owner: user.username }] } : { owner: user.username };
  const [channels, rules] = await Promise.all([channelsCol().find(vis).sort({ name: 1 }).toArray(), rulesCol().find(vis).sort({ name: 1 }).toArray()]);
  const ids = channels.map((c) => String(c._id));
  const recent = await outbox()
    .find({ channelId: { $in: ids }, status: { $ne: 'digest' } }, { projection: { channelId: 1, msg: 1, status: 1, attempts: 1, lastError: 1, createdAt: 1, sentAt: 1, quietUntil: 1 } })
    .sort({ createdAt: -1 })
    .limit(50)
    .toArray();
  return {
    isAdmin: admin,
    types: Object.fromEntries(Object.entries(TYPES).map(([k, t]) => [k, { label: t.label, personal: Boolean(t.personal), fields: t.fields.filter((f) => admin || !f.adminOnly) }])),
    events: Object.entries(EVENTS)
      .filter(([, e]) => !e.hidden)
      .map(([id, e]) => ({ id, label: e.label })),
    severities: SEVERITIES,
    channels: channels.map(publicChannel),
    rules: rules.map((r) => ({ id: String(r._id), name: r.name, events: r.events, minSeverity: r.minSeverity, delivery: r.delivery, channels: r.channels, owner: r.owner || null, enabled: r.enabled !== false })),
    settings: admin ? publicSettings(await settings()) : null,
    recent: recent.map((r) => ({ id: String(r._id), channel: channels.find((c) => String(c._id) === r.channelId)?.name || '?', event: r.msg.event, title: r.msg.title, severity: r.msg.severity, status: r.status, attempts: r.attempts || 0, error: r.lastError || null, at: r.createdAt, sentAt: r.sentAt || null, quietUntil: r.quietUntil || null })),
  };
}

let started = false;
async function start() {
  if (started) return;
  started = true;
  await outbox().createIndex({ status: 1, nextAt: 1 });
  await outbox().createIndex({ channelId: 1, createdAt: -1 });
  await outbox().createIndex({ createdAt: 1 }, { expireAfterSeconds: 30 * 86400 });
  await rulesCol().createIndex({ events: 1 });
  require('../soc/bus').subscribe((e) => onBus(e));
  setInterval(() => tick().catch((err) => log.warn(`Notify tick: ${err.message}`)), 15_000).unref();
}

module.exports = { EVENTS, SEVERITIES, start, overview, settings, setSettings, createChannel, updateChannel, removeChannel, testChannel, createRule, updateRule, removeRule, dispatch, message, quietUntil, tick, sendDigests, watchAgents, onBus };
