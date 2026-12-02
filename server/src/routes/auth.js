/**
 * =============================================================================
 * routes/auth.js — Signing in to Behemoth
 * =============================================================================
 *   POST /api/auth/login         { username, password } → one of:
 *                                  { needCode: true }               2FA code next
 *                                  { enroll: { qrSvg, secret } }    account without
 *                                                                   2FA yet: scan,
 *                                                                   then code
 *                                  { mustChangePassword: true }     (dev mode only —
 *                                                                   normally after
 *                                                                   the code)
 *                                  { user }                         signed in (dev mode)
 *   POST /api/auth/verify        { code } → { user } | { mustChangePassword: true }
 *   POST /api/auth/new-password  { password } → { user }   (accounts with a
 *                                                          temporary password)
 *   GET  /api/auth/me            → { user, stepUpUntil, prefs, capabilities }
 *                                  (capabilities.container: running in a
 *                                  container → the desktop hides host-only apps)
 *   POST /api/auth/logout
 *   POST /api/auth/step-up       { code } → { stepUpUntil }
 *   POST /api/auth/password      { current, password }    (change your own
 *                                                          password)
 *
 * Accounts (services/consoleUsers.js) are Behemoth's OWN accounts, kept in
 * Behemoth's database (local or remote MongoDB, picked at install time) —
 * the first admin is made by install.sh, the rest in the Users app. Each has
 * its own password + 2FA (set up at the first sign-in with a QR code), then
 * a new password if theirs is temporary. Session users carry kind:'console'
 * (the only kind) so other code can tell a person from a background job.
 *
 * Every step after the password has 5 minutes and 5 wrong codes before the
 * password step must be repeated. Wrong username and wrong password give the
 * SAME answer and take the same time (a dummy bcrypt compare runs for unknown
 * names) so the form can't be used to find out which usernames exist.
 *
 * Dev mode (DEV_SKIP_SECURITY_PROMPTS=true, refused in production): no 2FA
 * code / setup. A temporary password must still be replaced.
 * =============================================================================
 */

const express = require('express');
const bcrypt = require('bcryptjs');
const QRCode = require('qrcode');
const rateLimit = require('express-rate-limit');
const { ObjectId } = require('mongodb');
const config = require('../config/env');
const audit = require('../utils/audit');
const totp = require('../utils/totp');
const secretBox = require('../utils/secretBox');
const consoleUsers = require('../services/consoleUsers');
const prefs = require('../services/prefs');
const { requireAuth, stepUpActive } = require('../middleware/auth');

const router = express.Router();

const PENDING_MS = 5 * 60 * 1000;
const MAX_CODE_TRIES = 5;
const ISSUER = 'Behemoth';
const DUMMY_HASH = bcrypt.hashSync(`dummy-${Date.now()}-${Math.random()}`, 12);

// Brute-force brake on everything that checks a password or a code:
// 20 tries per 15 minutes per IP (successful requests don't count).
const authLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  limit: 20,
  standardHeaders: 'draft-8',
  legacyHeaders: false,
  skipSuccessfulRequests: true,
  handler(req, res) {
    audit.event('console.ratelimit.exceeded', req, { message: 'too many sign-in attempts' });
    res.status(429).json({ error: 'Too many attempts. Wait 15 minutes and try again.' });
  },
});

const regenerate = (req) => new Promise((resolve, reject) => req.session.regenerate((err) => (err ? reject(err) : resolve())));
const save = (req) => new Promise((resolve, reject) => req.session.save((err) => (err ? reject(err) : resolve())));

/** The signed-in person as the browser sees it. */
const sessionUserJson = (s) => ({ id: s.id, username: s.username, displayName: s.displayName || '', email: s.email || '', kind: 'console', role: s.role || 'viewer' });

// -----------------------------------------------------------------------------
// 2FA code checks (each code works ONCE: atomic lastStep update)
// -----------------------------------------------------------------------------
/** Is this the account's current 2FA code (and not used before)? */
async function checkCode(userId, code) {
  const doc = await consoleUsers.byId(userId);
  if (!doc?.twoFactor?.enabled) return false;
  const secret = secretBox.open(doc.twoFactor.secret);
  if (!secret) return false;
  const lastStep = doc.twoFactor.lastStep || 0;
  const step = totp.verify(secret, code, { afterStep: lastStep });
  if (step === null) return false;
  const res = await consoleUsers.col().updateOne({ _id: doc._id, 'twoFactor.lastStep': lastStep }, { $set: { 'twoFactor.lastStep': step } });
  return res.modifiedCount === 1;
}

/**
 * Sign the person in: NEW session id (no session fixation), who they are,
 * idle timer started, risky actions unlocked for a few minutes.
 */
async function completeLogin(req, sessionUser, message) {
  await regenerate(req);
  req.session.user = sessionUser;
  req.session.signedInAt = Date.now();
  req.session.lastActiveAt = Date.now(); // idle timeout (middleware/auth.js)
  req.session.stepUpUntil = Date.now() + config.session.stepUpMinutes * 60 * 1000;
  await save(req);
  await consoleUsers.col().updateOne({ _id: new ObjectId(sessionUser.id) }, { $set: { lastLoginAt: new Date() } });
  audit.event('console.login.success', req, { srcuser: sessionUser.username, message: [`role ${sessionUser.role}`, message].filter(Boolean).join(' · ') });
  await noteAddress(sessionUser, req).catch(() => {});
}

/**
 * Notifications: a sign-in from an address this account hasn't used before
 * (its last 20 addresses are kept on the account). The very first sign-in
 * just learns the address — no alert for a brand-new account.
 */
async function noteAddress(sessionUser, req) {
  const ip = String(req.ip || '').replace(/^::ffff:/, '');
  if (!ip) return;
  const _id = new ObjectId(sessionUser.id);
  const u = await consoleUsers.col().findOne({ _id }, { projection: { knownIps: 1 } });
  const known = Array.isArray(u?.knownIps) ? u.knownIps : [];
  if (known.length && !known.includes(ip)) require('../soc/bus').publish('login.new_ip', { user: sessionUser.username, ip, userAgent: String(req.get('user-agent') || '').slice(0, 120) });
  await consoleUsers.col().updateOne({ _id }, { $set: { knownIps: [ip, ...known.filter((x) => x !== ip)].slice(0, 20) } });
}

const consoleSessionUser = (u) => ({ id: String(u._id), username: u.username, displayName: u.displayName || '', email: u.email || '', kind: 'console', role: u.role });

/** The pending step after the password, or null if it timed out. */
function pendingOf(req) {
  const p = req.session?.pending;
  if (!p || Date.now() - p.at > PENDING_MS) {
    if (req.session) delete req.session.pending;
    return null;
  }
  return p;
}

/** Start 2FA setup for an account without 2FA yet: a new secret + its QR code. */
async function startEnroll(req, u) {
  const secret = totp.generateSecret();
  const uri = totp.otpauthUri({ secret, account: u.username, issuer: ISSUER });
  req.session.pending = { kind: 'console', stage: 'enroll', userId: String(u._id), username: u.username, at: Date.now(), tries: 0, enrollSecret: secretBox.seal(secret) };
  await save(req);
  const qrSvg = await QRCode.toString(uri, { type: 'svg', margin: 1, errorCorrectionLevel: 'M' });
  // The secret is also shown as text, for typing in when the camera can't scan.
  return { enroll: { qrSvg, secret: secret.replace(/(.{4})/g, '$1 ').trim(), account: u.username, issuer: ISSUER } };
}

// -----------------------------------------------------------------------------
// Step 1 — password
// -----------------------------------------------------------------------------
router.post('/login', authLimiter, async (req, res, next) => {
  try {
    const name = String(req.body?.username || '').trim().toLowerCase().slice(0, 254);
    const password = String(req.body?.password || '').slice(0, 1024);
    if (!name || !password) return res.status(400).json({ error: 'Enter your username and password.' });

    const cu = await consoleUsers.byLogin(name);
    // Unknown name: still run a bcrypt compare (DUMMY_HASH) so the answer takes
    // the same time as a wrong password — the form can't reveal who exists.
    const ok = await bcrypt.compare(password, cu?.passwordHash || DUMMY_HASH);
    if (!cu || !ok || cu.active === false) {
      audit.event('console.login.failed', req, { srcuser: name, message: !cu ? 'unknown user' : !ok ? 'wrong password' : 'account disabled' });
      return res.status(401).json({ error: 'Wrong username or password.' });
    }
    await regenerate(req);
    if (config.devSkipSecurityPrompts) {
      if (cu.mustChangePassword) {
        req.session.pending = { kind: 'console', stage: 'password', userId: String(cu._id), username: cu.username, at: Date.now(), tries: 0 };
        await save(req);
        return res.json({ mustChangePassword: true });
      }
      await completeLogin(req, consoleSessionUser(cu), 'dev mode: 2FA skipped');
      return res.json({ user: sessionUserJson(req.session.user) });
    }
    if (!cu.twoFactor?.enabled) return res.json(await startEnroll(req, cu));
    req.session.pending = { kind: 'console', stage: 'code', userId: String(cu._id), username: cu.username, at: Date.now(), tries: 0 };
    await save(req);
    return res.json({ needCode: true });
  } catch (err) {
    return next(err);
  }
});

// -----------------------------------------------------------------------------
// Step 2 — 2FA code (or the first code from a newly scanned QR)
// -----------------------------------------------------------------------------
router.post('/verify', authLimiter, async (req, res, next) => {
  try {
    const pending = pendingOf(req);
    if (!pending || pending.stage === 'password') return res.status(401).json({ error: 'That took too long — sign in again.', code: 'RESTART' });

    let ok = false;
    if (pending.stage === 'enroll') {
      const secret = secretBox.open(pending.enrollSecret);
      const step = secret ? totp.verify(secret, req.body?.code) : null;
      if (step !== null) {
        await consoleUsers.col().updateOne({ _id: new ObjectId(pending.userId) }, { $set: { twoFactor: { enabled: true, secret: pending.enrollSecret, lastStep: step, enabledAt: new Date() } } });
        audit.event('console.2fa.enrolled', req, { srcuser: pending.username });
        ok = true;
      }
    } else {
      ok = await checkCode(pending.userId, req.body?.code);
    }

    if (!ok) {
      pending.tries += 1;
      audit.event('console.2fa.failed', req, { srcuser: pending.username, message: `wrong or reused code (try ${pending.tries})` });
      if (pending.tries >= MAX_CODE_TRIES) {
        delete req.session.pending;
        await save(req);
        return res.status(401).json({ error: 'Too many wrong codes — sign in again.', code: 'RESTART' });
      }
      await save(req);
      return res.status(401).json({ error: pending.stage === 'enroll' ? "That code doesn't match — check the authenticator entry you just added and try the current code." : 'Wrong code. Codes can only be used once — wait for the next one.' });
    }

    const cu = await consoleUsers.byId(pending.userId);
    if (!cu || cu.active === false) return res.status(401).json({ error: 'Sign in again.', code: 'RESTART' });
    if (cu.mustChangePassword) {
      req.session.pending = { ...pending, stage: 'password', at: Date.now(), tries: 0, enrollSecret: undefined };
      await save(req);
      return res.json({ mustChangePassword: true });
    }
    await completeLogin(req, consoleSessionUser(cu));
    return res.json({ user: sessionUserJson(req.session.user), stepUpUntil: req.session.stepUpUntil });
  } catch (err) {
    return next(err);
  }
});

// -----------------------------------------------------------------------------
// Step 3 (accounts with a temporary password) — choose your own
// -----------------------------------------------------------------------------
router.post('/new-password', authLimiter, async (req, res, next) => {
  try {
    const pending = pendingOf(req);
    if (!pending || pending.kind !== 'console' || pending.stage !== 'password') return res.status(401).json({ error: 'That took too long — sign in again.', code: 'RESTART' });
    const cu = await consoleUsers.byId(pending.userId);
    if (!cu || cu.active === false) return res.status(401).json({ error: 'Sign in again.', code: 'RESTART' });
    await consoleUsers.setPassword(cu, String(req.body?.password || ''));
    audit.event('console.account.password_changed', req, { srcuser: cu.username, message: 'replaced temporary password' });
    await completeLogin(req, consoleSessionUser({ ...cu, mustChangePassword: false }));
    return res.json({ user: sessionUserJson(req.session.user) });
  } catch (err) {
    if (err.status) return res.status(err.status).json({ error: err.message, code: err.code });
    return next(err);
  }
});

// -----------------------------------------------------------------------------
// Session info / sign out / step-up / change own password
// -----------------------------------------------------------------------------
router.get('/me', requireAuth, async (req, res, next) => {
  try {
    res.json({
      user: sessionUserJson(req.session.user),
      stepUpUntil: stepUpActive(req) ? req.session.stepUpUntil : 0,
      idleMinutes: config.session.idleMinutes,
      prefs: await prefs.get(req.session.user),
      // apps.disabled: switched off in the App Store → the desktop hides them.
      // hostAgent: in Docker, a host agent brings the host-only apps that can use it back (agents/host.js).
      capabilities: {
        container: config.container,
        hostAgent: config.container ? Boolean(await require('../agents/host').active().catch(() => null)) : false,
        apps: { disabled: require('../services/apps').disabledList() },
        // Custom apps (.bhm, Phase 19): their icons + entry pages for the desktop.
        customApps: await require('../bhm')
          .list()
          .catch(() => []),
      },
    });
  } catch (err) {
    next(err);
  }
});

router.post('/logout', (req, res) => {
  const username = req.session?.user?.username;
  if (username) audit.event('console.logout', req, { srcuser: username });
  if (!req.session) return res.json({ ok: true });
  return req.session.destroy(() => {
    res.clearCookie(config.session.cookieName);
    res.json({ ok: true });
  });
});

router.post('/step-up', authLimiter, requireAuth, async (req, res, next) => {
  try {
    const u = req.session.user;
    const ok = await checkCode(u.id, req.body?.code);
    if (!ok) {
      audit.event('console.stepup.failed', req);
      return res.status(401).json({ error: 'Wrong code. Codes can only be used once — wait for the next one.' });
    }
    req.session.stepUpUntil = Date.now() + config.session.stepUpMinutes * 60 * 1000;
    await save(req);
    audit.event('console.stepup.success', req);
    return res.json({ stepUpUntil: req.session.stepUpUntil });
  } catch (err) {
    return next(err);
  }
});

router.post('/password', authLimiter, requireAuth, async (req, res, next) => {
  try {
    const u = req.session.user;
    const cu = await consoleUsers.byId(u.id);
    if (!(await bcrypt.compare(String(req.body?.current || ''), cu.passwordHash))) {
      audit.event('console.account.password_change_failed', req, { message: 'wrong current password' });
      return res.status(400).json({ error: 'Your current password is wrong.' });
    }
    await consoleUsers.setPassword(cu, String(req.body?.password || ''));
    audit.event('console.account.password_changed', req);
    return res.json({ ok: true });
  } catch (err) {
    if (err.status) return res.status(err.status).json({ error: err.message, code: err.code });
    return next(err);
  }
});

module.exports = router;
// For actions that need a FRESH code (not the 5-minute step-up), with the
// same replay protection.
module.exports.checkCode = checkCode;
