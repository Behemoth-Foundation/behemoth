/**
 * =============================================================================
 * soc/response.js — Block / unblock addresses (by a person or automatically)
 * =============================================================================
 * Two places an address can be blocked:
 *
 *   app   the APP block list (MongoDB "blockedips" in Behemoth's database).
 *         Apps enforce it themselves — the Behemoth agent package pulls it
 *         every minute and refuses every request from a listed address with
 *         403 (and firewalls can pull it as a feed). THE way to stop web
 *         attackers behind a proxy/CDN like Cloudflare: the server firewall
 *         only ever sees the proxy's addresses for that traffic. Timed
 *         blocks end by themselves (TTL index on expiresAt, made here).
 *   ufw   the server firewall, through the root wrapper /usr/local/sbin/
 *         behemoth-fw (deploy/behemoth-fw: "deny from <ip>" rules marked
 *         "Behemoth SOC block"; sudoers allows exactly block / unblock / list).
 *         For traffic that reaches the server directly: SSH, scans of the
 *         bare IP, other open ports. Timed UFW blocks are removed
 *         by the sweep here (every minute).
 *
 * "ufw" means NETWORK level: besides this server's UFW it goes to every
 * firewall a site chose (soc/firewalls.js — the Behemoth agent on another
 * server, a Cloudflare IP list…). The keys that worked are kept in the
 * action's okTargets ('ufw', 'agent:<id>', 'cf:<account>:<list>'), so
 * unblocking and expiry undo exactly those. (Firewalls that PULL the block
 * list get it from /feed/blocklist.txt — agents/feed.js.)
 *
 * Every block passes the safety rails first (soc/ipSafety.js check() + an
 * IP someone signed in from in the last 24 h) and is recorded in socActions,
 * Behemoth's audit log and every open incident about that address.
 *
 * Auto-block (rules with autoBlock, SOC_AUTO_BLOCK=true): SOC_AUTO_BLOCK_HOURS
 * long, at most SOC_AUTO_BLOCK_MAX_PER_HOUR per hour — past that it raises
 * one "too many automatic blocks" alert per hour instead of blocking.
 * =============================================================================
 */

const { execFile } = require('node:child_process');
const config = require('../config/env');
const store = require('./store');
const ipSafety = require('./ipSafety');
const audit = require('../utils/audit');
const log = require('../utils/logger')('soc');

const HOUR = 60 * 60 * 1000;
const SUCCESS_TYPES = ['ssh.auth.accepted', 'app.auth.login.success', 'console.login.success'];
const httpError = (status, message) => Object.assign(new Error(message), { status });
const isLinux = process.platform === 'linux';

// -----------------------------------------------------------------------------
// The UFW wrapper
// -----------------------------------------------------------------------------
function ufw(args) {
  return new Promise((resolve) => {
    if (!isLinux) return resolve({ ok: false, error: 'The server firewall (UFW) is only managed on a Linux server.', unavailable: true });
    execFile('sudo', ['-n', config.soc.ufwHelper, ...args], { timeout: 30_000, env: { PATH: process.env.PATH, LANG: 'C' } }, (err, stdout, stderr) => {
      if (err) {
        const msg = String(stderr || err.message).trim().slice(0, 300);
        return resolve({ ok: false, error: /password is required|not allowed|no such file/i.test(msg) ? 'Not allowed to change UFW yet — redeploy (deploy.sh installs behemoth-fw and its sudoers rule).' : msg, unavailable: /password is required|not allowed|no such file/i.test(msg) });
      }
      let out = {};
      try {
        out = JSON.parse(String(stdout).trim().split('\n').pop() || '{}');
      } catch {
        /* plain output */
      }
      return resolve({ ok: true, ...out });
    });
  });
}

/** The SOC's current UFW blocks (from the wrapper), or null when unavailable. */
async function ufwList() {
  const r = await ufw(['list']);
  return r.ok ? r.blocks || [] : null;
}

// -----------------------------------------------------------------------------
// Safety
// -----------------------------------------------------------------------------
/**
 * Can this address be blocked? → { reason, soft } (reason null = yes).
 *   hard  ipSafety.check(): Cloudflare, private, trusted, yourself, too wide —
 *         never, whoever asks
 *   soft  someone SIGNED IN from it in the last 24 h. Usually one of us — so
 *         automatic blocks always skip it — but it's also exactly what a
 *         break-in looks like (failed attempts, then a success), so a person
 *         may block it anyway ("force").
 */
async function refusal(rawIp, { byIp } = {}) {
  const hard = ipSafety.check(rawIp, { byIp });
  if (hard) return { reason: hard, soft: false };
  const soft = await signedInRecently(rawIp);
  return { reason: soft, soft: Boolean(soft) };
}

/** Just the reason (null = OK), counting the soft check too. */
async function whyNot(rawIp, opts) {
  return (await refusal(rawIp, opts)).reason;
}

async function signedInRecently(rawIp) {
  const t = ipSafety.parse(rawIp);
  const since = new Date(Date.now() - 24 * HOUR);
  const recent = await store
    .events()
    .distinct('srcip', { type: { $in: SUCCESS_TYPES }, t: { $gte: since } });
  if (recent.length) {
    const target = ipSafety.listOf([t.text]);
    const hit = recent.find((ip) => {
      const p = ipSafety.parse(ip);
      return p && p.family === t.family && target.check(p.ip, p.family === 4 ? 'ipv4' : 'ipv6');
    });
    if (hit) return `Someone signed in from ${hit} in the last 24 hours — usually one of us. Check the sign-ins first; block anyway only if that sign-in wasn't ours.`;
  }
  return null;
}

// -----------------------------------------------------------------------------
// Block / unblock
// -----------------------------------------------------------------------------
async function blockApp(ip, { reason, by, auto, expiresAt }) {
  const now = new Date();
  const r = await store
    .getClientDb()
    .collection('blockedips')
    .updateOne(
      { ip },
      { $setOnInsert: { ip, reason: String(reason).slice(0, 200), createdBy: String(by).slice(0, 60), auto: Boolean(auto), hits: 0, createdAt: now, updatedAt: now, ...(expiresAt ? { expiresAt } : {}) } },
      { upsert: true },
    );
  return r.upsertedCount ? { ok: true } : { ok: true, already: true };
}

/**
 * Block an address.
 * @param {object} o
 * @param {string} o.ip
 * @param {Array<'app'|'ufw'>} o.targets
 * @param {number} [o.hours] - 0 = until unblocked
 * @param {string} [o.reason]
 * @param {string} o.by - username, or 'SOC (auto)'
 * @param {boolean} [o.auto]
 * @param {string} [o.rule] @param {*} [o.alertId] @param {*} [o.incidentId]
 * @param {import('express').Request} [o.req] - a person's request (audit + "not yourself")
 * @param {boolean} [o.force] - a person blocks despite a recent sign-in (soft refusal only)
 */
async function block({ ip, targets, hours = 0, reason = '', by, auto = false, rule, alertId, incidentId, req, force = false }) {
  const t = ipSafety.parse(ip);
  if (!t) throw httpError(400, "That isn't an IP address or range.");
  const why = await refusal(t.text, { byIp: req?.ip });
  if (why.reason && !(why.soft && force && !auto)) throw httpError(400, why.reason);
  const want = [...new Set((targets || []).filter((x) => x === 'app' || x === 'ufw'))];
  if (!want.length) throw httpError(400, 'Choose where to block it (the app block list, the server firewall, or both).');
  const h = Math.max(0, Math.min(Number(hours) || 0, 24 * 365));
  const expiresAt = h ? new Date(Date.now() + h * HOUR) : null;
  const why2 = String(reason || (rule ? `SOC rule ${rule}` : 'Blocked from the SOC')).slice(0, 200);

  const results = {};
  if (want.includes('app')) {
    try {
      results.app = await blockApp(t.text, { reason: why2, by: auto ? 'soc (auto)' : `soc:${by}`, auto, expiresAt });
    } catch (err) {
      results.app = { ok: false, error: err.message };
    }
  }
  if (want.includes('ufw')) {
    // This server's UFW + every site's chosen firewall (soc/firewalls.js).
    const firewalls = require('./firewalls');
    for (const target of await firewalls.networkTargets()) results[target.key] = await target.block(t.text, h, why2);
    if (!Object.keys(results).some((k) => k !== 'app')) results.ufw = { ok: false, error: 'No network firewall is set up (UFW here, or a site\'s firewall in the Sites app).' };
  }

  const okTargets = Object.entries(results)
    .filter(([, r]) => r.ok)
    .map(([k]) => k);
  const action = { kind: 'block', ip: t.text, targets: want, results, okTargets, active: okTargets.length > 0, expiresAt, hours: h, reason: why2, by, auto, rule, alertId, incidentId, t: new Date() };
  await store.actions().insertOne(action);

  const fwLabel = require('./firewalls').label;
  const where = okTargets.map(fwLabel).join(' + ');
  const failed = Object.entries(results).filter(([, r]) => !r.ok);
  const failText = failed.map(([k, r]) => `${fwLabel(k)}: ${r.error}`).join('; ');
  const text = okTargets.length
    ? `${auto ? 'Auto-blocked' : 'Blocked'} ${t.text} in ${where}${h ? ` for ${h} h` : ''}${rule ? ` (rule ${rule})` : ''}${failed.length ? ` — not in ${failText}` : ''}`
    : `${auto ? 'Auto-block' : 'Block'} of ${t.text} failed${rule ? ` (rule ${rule})` : ''} — ${failText}`;
  audit.event(auto ? 'console.soc.auto_block' : 'console.soc.block', req || null, { srcuser: by, target: t.text, message: text });
  await require('./incidents').logAction(t.text, text, by);
  if (alertId && okTargets.length) await store.alerts().updateOne({ _id: alertId }, { $set: { autoBlocked: auto || undefined, blocked: true } });
  if (!okTargets.length) throw httpError(502, text);
  require('./bus').publish('block.created', { ip: t.text, auto: Boolean(auto), by, rule: rule || null, targets: okTargets.join(','), reason: why2, hours: h });
  return action;
}

/**
 * Unblock an address (everywhere the SOC knows of, or just `targets`).
 * Removes app-list blocks made outside the SOC too (step-up protected).
 */
async function unblock({ ip, targets = ['app', 'ufw'], by, req, note }) {
  const t = ipSafety.parse(ip);
  if (!t) throw httpError(400, "That isn't an IP address or range.");
  const results = {};
  if (targets.includes('app')) {
    const r = await store.getClientDb().collection('blockedips').deleteOne({ ip: t.text });
    results.app = { ok: true, removed: r.deletedCount };
  }
  if (targets.includes('ufw')) {
    // Everywhere a block of this address worked + every current target.
    const firewalls = require('./firewalls');
    const done = await store.actions().distinct('okTargets', { ip: t.text, kind: 'block', active: true });
    const keys = new Set([...done.filter((k) => k !== 'app'), ...(await firewalls.networkTargets()).map((x) => x.key)]);
    for (const key of keys) {
      const target = await firewalls.targetByKey(key);
      if (target) results[key] = await target.unblock(t.text);
    }
  }
  await store.actions().updateMany({ ip: t.text, kind: 'block', active: true }, { $set: { active: false, endedAt: new Date(), endedBy: by } });
  const action = { kind: 'unblock', ip: t.text, targets, results, by, note, t: new Date() };
  await store.actions().insertOne(action);
  const text = `Unblocked ${t.text}${note ? ` (${note})` : ''}`;
  audit.event('console.soc.unblock', req || null, { srcuser: by, target: t.text, message: `${text} — ${Object.entries(results).map(([k, r]) => `${k}: ${r.ok ? 'ok' : r.error}`).join(', ')}` });
  await require('./incidents').logAction(t.text, text, by);
  return action;
}

// -----------------------------------------------------------------------------
// Automatic blocks (soc/engine.js)
// -----------------------------------------------------------------------------
let capAlertedHour = 0;

async function autoBlock({ ip, rule, alert }) {
  if (!config.soc.autoBlock) return null;
  const targets = rule.autoBlock === 'both' ? ['app', 'ufw'] : [rule.autoBlock];
  // Already blocked by the SOC (and still in force)? Nothing to do.
  const active = await store.actions().findOne({ ip, kind: 'block', active: true, $or: [{ expiresAt: null }, { expiresAt: { $gt: new Date() } }] });
  if (active) return null;
  // Tried in the last 10 minutes and it failed (e.g. UFW not set up)? Don't
  // retry on every repeat hit — the alert is there for a person.
  if (await store.actions().findOne({ ip, kind: 'block', auto: true, t: { $gte: new Date(Date.now() - 10 * 60 * 1000) } })) return null;
  if (await whyNot(ip)) return null; // trusted / Cloudflare / signed in recently — quietly skip

  // Only blocks that WORKED count towards the cap.
  const lastHour = await store.actions().countDocuments({ kind: 'block', auto: true, 'okTargets.0': { $exists: true }, t: { $gte: new Date(Date.now() - HOUR) } });
  if (lastHour >= config.soc.autoBlockMaxPerHour) {
    const hour = Math.floor(Date.now() / HOUR);
    if (capAlertedHour !== hour) {
      capAlertedHour = hour;
      const normalize = require('./normalize');
      await require('./engine').ingest([normalize.make({ source: 'soc', type: 'soc.autoblock.cap_reached', severity: 'high', message: `${lastHour} automatic blocks in the last hour (limit SOC_AUTO_BLOCK_MAX_PER_HOUR=${config.soc.autoBlockMaxPerHour}) — ${ip} and later attackers were NOT blocked` })]);
    }
    return null;
  }
  try {
    return await block({ ip, targets, hours: config.soc.autoBlockHours, reason: `SOC auto-block: ${rule.title}`, by: 'SOC (auto)', auto: true, rule: rule.id, alertId: alert?._id, incidentId: alert?.incidentId });
  } catch (err) {
    log.warn(`Auto-block of ${ip} (${rule.id}) failed: ${err.message}`);
    return null;
  }
}

// -----------------------------------------------------------------------------
// Expiry sweep (UFW — the app list's TTL index handles that one)
// -----------------------------------------------------------------------------
async function sweep() {
  const due = await store
    .actions()
    .find({ kind: 'block', active: true, expiresAt: { $ne: null, $lte: new Date() } })
    .limit(200)
    .toArray();
  for (const a of due) {
    let ok = true;
    const firewalls = require('./firewalls');
    for (const key of (a.okTargets || []).filter((k) => k !== 'app')) {
      const target = await firewalls.targetByKey(key);
      if (!target) continue;
      const r = await target.unblock(a.ip);
      // An unreachable agent / UFW that isn't set up any more doesn't hold the
      // expiry up (an agent's own timeout ends it anyway); other failures retry.
      if (!r.ok && !r.unavailable && !/offline|AGENT|not set up/i.test(String(r.error))) ok = false;
      if (!r.ok) log.warn(`Expiring the block on ${a.ip} in ${firewalls.label(key)} failed: ${r.error}`);
    }
    if (ok) {
      await store.actions().updateOne({ _id: a._id }, { $set: { active: false, endedAt: new Date(), endedBy: 'expired' } });
      await require('./incidents').logAction(a.ip, `Block on ${a.ip} expired`, 'SOC');
    }
  }
}

// -----------------------------------------------------------------------------
// Everything that's blocked right now (Blocks tab)
// -----------------------------------------------------------------------------
async function current() {
  const now = new Date();
  const [appRows, socRows, ufwRows] = await Promise.all([
    store
      .getClientDb()
      .collection('blockedips')
      .find({ $or: [{ expiresAt: { $exists: false } }, { expiresAt: null }, { expiresAt: { $gt: now } }] })
      .sort({ createdAt: -1 })
      .limit(1000)
      .toArray(),
    store.actions().find({ kind: 'block', active: true }).sort({ t: -1 }).limit(1000).toArray(),
    ufwList(),
  ]);
  const byIp = new Map();
  const row = (ip) => byIp.get(ip) || byIp.set(ip, { ip, app: null, ufw: null, soc: null }).get(ip);
  for (const b of appRows) row(b.ip).app = { reason: b.reason, by: b.auto ? 'auto' : b.createdBy, since: b.createdAt, expiresAt: b.expiresAt || null, hits: b.hits || 0, lastHitAt: b.lastHitAt || null };
  // Where each SOC block is in force, by name (agents by their server's name).
  const agentNames = socRows.some((a) => (a.okTargets || []).some((k) => k.startsWith('agent:'))) ? new Map((await require('../agents').list()).map((x) => [x.id, x.name])) : new Map();
  const whereOf = (keys) => (keys || []).filter((k) => k !== 'app' && k !== 'ufw').map((k) => (k.startsWith('agent:') ? `${agentNames.get(k.slice(6)) || 'agent'} firewall` : require('./firewalls').label(k)));
  for (const a of socRows) if (!row(a.ip).soc) row(a.ip).soc = { id: a._id, by: a.by, auto: a.auto, rule: a.rule, reason: a.reason, since: a.t, expiresAt: a.expiresAt, targets: a.okTargets, where: whereOf(a.okTargets) };
  if (ufwRows) for (const u of ufwRows) row(u.ip).ufw = { since: null };
  return { items: [...byIp.values()], ufwAvailable: ufwRows !== null };
}

let sweepTimer = null;
function start() {
  sweepTimer = setInterval(() => sweep().catch((err) => log.warn(`Block sweep failed: ${err.message}`)), 60 * 1000);
  sweepTimer.unref();
}

module.exports = { block, unblock, autoBlock, whyNot, refusal, current, sweep, start, ufw };
