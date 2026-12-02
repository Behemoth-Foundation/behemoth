/**
 * =============================================================================
 * middleware/auth.js — Who may use the Behemoth API
 * =============================================================================
 *   requireAuth    signed in (password + 2FA) AND still allowed, checked on
 *                  EVERY request:
 *                    the account is still active (Users app); its role
 *                    is re-read too, so a role change applies at once
 *                    (no sign-out needed)
 *                  + the idle timeout (background requests don't count).
 *   requireStepUp  for risky actions (edit .env, files, kill, restart…): a 2FA
 *                  code from the last BEHEMOTH_STEP_UP_MINUTES (the client shows
 *                  the code pop-up on 403 STEP_UP_REQUIRED). Viewers (read-only
 *                  accounts) are refused here, whatever their code.
 *   requireAdmin   the Users app and other admin-only actions: role "admin".
 *
 * DEV_SKIP_LOGIN (local testing ONLY — Behemoth refuses to start with it in
 * production): a request without a session is signed in by itself
 * (devSignIn) as DEV_LOGIN_AS, or else the oldest active admin. A brand-new
 * database with no admin gets one called "dev" (a random password nobody
 * knows — it can only be used through this switch). Audited as
 * console.login.success "DEV_SKIP_LOGIN".
 * =============================================================================
 */

const { ObjectId } = require('mongodb');
const config = require('../config/env');
const db = require('../config/db');
const audit = require('../utils/audit');

// "Still allowed?" — cached briefly so every request doesn't hit the database,
// but short enough that a disable / role change takes effect quickly.
const CACHE_MS = 30 * 1000;
const cache = new Map(); // `${kind}:${id}` → { active, role, at }

async function lookup(user) {
  const kind = user.kind || 'console';
  const key = `${kind}:${user.id}`;
  const hit = cache.get(key);
  if (hit && Date.now() - hit.at < CACHE_MS) return hit;
  let found = { active: false, role: null };
  try {
    const u = await db.getClient().db().collection('consoleUsers').findOne({ _id: new ObjectId(user.id) }, { projection: { active: 1, role: 1 } });
    found = { active: Boolean(u && u.active !== false), role: u?.role || null };
  } catch {
    /* not allowed */
  }
  const entry = { ...found, at: Date.now() };
  cache.set(key, entry);
  return entry;
}

/** Forget a cached answer (after a Users-page change). */
const forget = (kind, id) => cache.delete(`${kind}:${id}`);

function endSession(req) {
  return new Promise((resolve) => {
    if (!req.session) return resolve();
    req.session.destroy(() => resolve());
  });
}

/** DEV_SKIP_LOGIN: put an account into this session without a sign-in. → the session user, or null. */
async function devSignIn(req) {
  if (!config.devSkipLogin || !req.session) return null;
  const users = db.getClient().db().collection('consoleUsers');
  let u = config.devLoginAs ? await users.findOne({ username: config.devLoginAs, active: { $ne: false } }) : await users.find({ role: 'admin', active: { $ne: false } }).sort({ createdAt: 1, _id: 1 }).limit(1).next();
  if (!u && !config.devLoginAs) {
    // A fresh database: make the "dev" admin (nobody knows its password).
    const bcrypt = require('bcryptjs');
    const crypto = require('node:crypto');
    const doc = { username: 'dev', displayName: 'Dev (DEV_SKIP_LOGIN)', role: 'admin', active: true, passwordHash: await bcrypt.hash(crypto.randomBytes(24).toString('hex'), 12), mustChangePassword: false, twoFactor: { enabled: false, lastStep: 0 }, createdBy: 'DEV_SKIP_LOGIN', createdAt: new Date() };
    const r = await users.insertOne(doc);
    u = { ...doc, _id: r.insertedId };
  }
  if (!u) return null;
  const sessionUser = { id: String(u._id), username: u.username, displayName: u.displayName || '', email: u.email || '', kind: 'console', role: u.role };
  req.session.user = sessionUser;
  req.session.signedInAt = Date.now();
  req.session.lastActiveAt = Date.now();
  req.session.stepUpUntil = Date.now() + 365 * 86400_000;
  audit.event('console.login.success', req, { srcuser: u.username, message: 'DEV_SKIP_LOGIN — no sign-in (local testing)' });
  return sessionUser;
}

async function requireAuth(req, res, next) {
  const user = req.session?.user || (await devSignIn(req).catch(() => null));
  if (!user) {
    audit.event('console.access.denied', req, { message: 'not signed in', severity: 'low' });
    return res.status(401).json({ error: 'Please sign in.', code: 'UNAUTHENTICATED' });
  }
  const now = await lookup(user);
  if (!now.active) {
    audit.event('console.access.denied', req, { srcuser: user.username, message: 'access removed — signed out' });
    await endSession(req);
    return res.status(401).json({ error: 'Your Behemoth access was removed.', code: 'UNAUTHENTICATED' });
  }
  if (now.role && now.role !== user.role) req.session.user = { ...user, role: now.role };
  // Idle timeout that live windows can't defeat: requests the GUI makes on
  // its own (auto-refreshing charts, "X-Behemoth-Background: 1") don't count as
  // activity, so an unattended screen still signs out after
  // BEHEMOTH_IDLE_MINUTES.
  const idleMs = config.session.idleMinutes * 60 * 1000;
  const lastActive = Number(req.session.lastActiveAt || req.session.signedInAt || 0);
  if (Date.now() - lastActive > idleMs) {
    audit.event('console.access.denied', req, { message: 'idle timeout — signed out', severity: 'info' });
    await endSession(req);
    return res.status(401).json({ error: `Signed out after ${config.session.idleMinutes} minutes without activity.`, code: 'UNAUTHENTICATED' });
  }
  if (req.get('x-behemoth-background') !== '1') req.session.lastActiveAt = Date.now();
  return next();
}

function stepUpActive(req) {
  return Number(req.session?.stepUpUntil || 0) > Date.now();
}

function requireStepUp(req, res, next) {
  if (req.session?.user?.role === 'viewer') {
    audit.event('console.access.denied', req, { message: 'read-only (viewer) account tried a change' });
    return res.status(403).json({ error: 'Your console account is read-only (viewer). Ask an admin if you need to make changes.', code: 'READ_ONLY' });
  }
  // Dev mode (DEV_SKIP_SECURITY_PROMPTS, never in production): no code pop-up.
  if (stepUpActive(req) || config.devSkipSecurityPrompts) return next();
  audit.event('console.access.denied', req, { message: 'step-up 2FA code required', severity: 'low' });
  return res.status(403).json({ error: 'Enter a 2FA code to confirm this action.', code: 'STEP_UP_REQUIRED' });
}

function requireAdmin(req, res, next) {
  if (req.session?.user?.role === 'admin') return next();
  audit.event('console.access.denied', req, { message: 'admin-only area' });
  return res.status(403).json({ error: 'Only console admins can do that.', code: 'ADMIN_ONLY' });
}

module.exports = { requireAuth, requireStepUp, requireAdmin, stepUpActive, forget };
