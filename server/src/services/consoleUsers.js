/**
 * =============================================================================
 * services/consoleUsers.js — Behemoth's accounts (the Users app)
 * =============================================================================
 * Everyone who signs in to Behemoth has an account HERE, stored in MongoDB
 * "consoleUsers" in Behemoth's own database (local or remote — whichever was
 * picked at install time; the 2FA secrets live there too, encrypted). The
 * first admin is created by install.sh / the setup wizard; admins add the
 * rest. Each person signs in with their own password + their own 2FA.
 *
 * Roles:
 *   admin     everything, including managing users
 *   operator  everything except managing users (edit .env, files, restart…)
 *   viewer    read-only: can look at everything, can't change anything (the
 *             2FA step-up refuses them — middleware/auth.js)
 *
 * A new account gets a TEMPORARY password (shown to the admin once). At the
 * first sign-in the person scans a QR code into an authenticator app (2FA is
 * mandatory) and then chooses their own password (the password rules in
 * utils/passwordPolicy.js). Reset password / reset 2FA work the same way.
 *
 * Secrets: bcrypt password hash; the 2FA secret encrypted (utils/secretBox.js).
 * Neither is ever sent to the browser.
 *
 * THE LAST ADMIN is protected: an admin can't be demoted, disabled or
 * deleted when no OTHER active admin would be left — otherwise nobody could
 * manage accounts any more (the only way back would be create-admin.js on
 * the server). Your own account is protected the same way (you can't demote,
 * disable or delete yourself).
 * =============================================================================
 */

const crypto = require('node:crypto');
const bcrypt = require('bcryptjs');
const { ObjectId } = require('mongodb');
const db = require('../config/db');
const passwordPolicy = require('../utils/passwordPolicy');

const ROLES = ['admin', 'operator', 'viewer'];
const { NAME_RE, NAME_HELP, EMAIL_RE } = require('../utils/accountRules');
const BCRYPT_ROUNDS = 12;

const httpError = (status, message, code) => Object.assign(new Error(message), { status, code });
const col = () => db.getClient().db().collection('consoleUsers');

let indexed = false;
async function ensureIndexes() {
  if (indexed) return;
  await col().createIndex({ username: 1 }, { unique: true });
  await col().createIndex({ email: 1 }, { unique: true, partialFilterExpression: { email: { $type: 'string', $gt: '' } } });
  indexed = true;
}

/** What the browser sees (never hashes or secrets). */
const publicUser = (u) => ({
  id: String(u._id),
  username: u.username,
  displayName: u.displayName || '',
  email: u.email || '',
  role: u.role,
  active: u.active !== false,
  twoFactor: Boolean(u.twoFactor?.enabled),
  mustChangePassword: Boolean(u.mustChangePassword),
  createdAt: u.createdAt,
  createdBy: u.createdBy || '',
  lastLoginAt: u.lastLoginAt || null,
});

/** A readable temporary password: 4 groups of 4 (e.g. "Hq7k-m2Rp-9vXs-T4e8"). */
function tempPassword() {
  const alphabet = 'ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnpqrstuvwxyz23456789';
  const bytes = crypto.randomBytes(16);
  const chars = [...bytes].map((b) => alphabet[b % alphabet.length]);
  return [0, 4, 8, 12].map((i) => chars.slice(i, i + 4).join('')).join('-');
}

async function list() {
  await ensureIndexes();
  const [users, sessions] = await Promise.all([col().find({}).sort({ username: 1 }).toArray(), sessionCounts()]);
  // + how many devices each person is signed in on right now.
  return users.map((u) => ({ ...publicUser(u), sessions: sessions.get(String(u._id)) || 0 }));
}

/**
 * Signed-in sessions per account id → Map(id → count). Sessions live in
 * "consoleSessions" (connect-mongo: { session: { user: { id } }, expires });
 * expired ones the TTL index hasn't removed yet don't count.
 */
async function sessionCounts() {
  const rows = await db
    .getClient()
    .db()
    .collection('consoleSessions')
    .aggregate([{ $match: { expires: { $gt: new Date() }, 'session.user.id': { $exists: true } } }, { $group: { _id: '$session.user.id', n: { $sum: 1 } } }])
    .toArray();
  return new Map(rows.map((r) => [String(r._id), r.n]));
}

/** Active admins other than `exceptId` (the last-admin guard). */
async function otherActiveAdmins(exceptId) {
  return col().countDocuments({ role: 'admin', active: { $ne: false }, _id: { $ne: new ObjectId(String(exceptId)) } });
}

/** Refuse a change that would leave Behemoth without any active admin. */
async function guardLastAdmin(u, what) {
  if (u.role !== 'admin' || u.active === false) return; // not an active admin now → nothing to lose
  if ((await otherActiveAdmins(u._id)) === 0) {
    throw httpError(409, `${u.username} is the only active admin — make someone else an admin first, then ${what}.`, 'LAST_ADMIN');
  }
}

async function byId(id) {
  if (!ObjectId.isValid(id)) return null;
  return col().findOne({ _id: new ObjectId(id) });
}

/** For sign-in: by username or email (lower-case). */
async function byLogin(name) {
  await ensureIndexes();
  return col().findOne({ $or: [{ username: name }, { email: name }] });
}

async function create({ username, displayName, email, role }, by) {
  await ensureIndexes();
  const u = String(username || '').trim().toLowerCase();
  if (!NAME_RE.test(u)) throw httpError(400, NAME_HELP);
  if (!ROLES.includes(role)) throw httpError(400, `Role must be one of: ${ROLES.join(', ')}.`);
  const mail = String(email || '').trim().toLowerCase();
  if (mail && !EMAIL_RE.test(mail)) throw httpError(400, "That email address doesn't look right.");
  // One name, one person: refuse a username or email that's already used.
  if (await col().findOne({ $or: [{ username: u }, ...(mail ? [{ email: mail }] : [])] }, { projection: { _id: 1 } })) {
    throw httpError(409, 'Another account already uses that username or email.');
  }
  const password = tempPassword();
  const doc = {
    username: u,
    displayName: String(displayName || '').trim().slice(0, 60),
    email: mail || undefined,
    role,
    active: true,
    passwordHash: await bcrypt.hash(password, BCRYPT_ROUNDS),
    mustChangePassword: true,
    twoFactor: { enabled: false, lastStep: 0 },
    createdAt: new Date(),
    createdBy: by,
  };
  try {
    const r = await col().insertOne(doc);
    return { user: publicUser({ ...doc, _id: r.insertedId }), tempPassword: password };
  } catch (err) {
    if (err.code === 11000) throw httpError(409, 'That username or email is already a console account.');
    throw err;
  }
}

/**
 * The FIRST admin from the browser setup wizard (setup/setupServer.js →
 * answers.json → install.sh → scripts/create-admin.js --setup-file). The
 * wizard already checked the password rules and the 2FA code, so the
 * account is created ready to use: password hash + sealed 2FA secret as
 * given, no temporary password.
 */
async function createFromSetup({ username, email, name, passwordHash, twoFactorSecret, lastStep }, by) {
  await ensureIndexes();
  const u = String(username || '').trim().toLowerCase();
  const mail = String(email || '').trim().toLowerCase();
  if (!NAME_RE.test(u)) throw httpError(400, NAME_HELP);
  if (mail && !EMAIL_RE.test(mail)) throw httpError(400, "That email address doesn't look right.");
  if (!/^\$2[aby]\$\d{2}\$/.test(String(passwordHash))) throw httpError(400, 'The setup answers have no valid password hash.');
  if (!require('../utils/secretBox').open(twoFactorSecret)) throw httpError(400, "The setup answers' 2FA secret can't be opened with BEHEMOTH_2FA_KEY (was the key changed?).");
  if (await col().findOne({ $or: [{ username: u }, ...(mail ? [{ email: mail }] : [])] }, { projection: { _id: 1 } })) {
    throw httpError(409, 'Another account already uses that username or email.', 'EXISTS');
  }
  const doc = {
    username: u,
    displayName: String(name || '').trim().slice(0, 60),
    email: mail || undefined,
    role: 'admin',
    active: true,
    passwordHash: String(passwordHash),
    mustChangePassword: false,
    twoFactor: { enabled: true, secret: twoFactorSecret, lastStep: Number(lastStep) || 0, enabledAt: new Date() },
    createdAt: new Date(),
    createdBy: by,
  };
  const r = await col().insertOne(doc);
  return publicUser({ ...doc, _id: r.insertedId });
}

async function update(id, changes, actingUser) {
  const u = await byId(id);
  if (!u) throw httpError(404, 'No such account.');
  const set = {};
  if (changes.displayName !== undefined) set.displayName = String(changes.displayName).trim().slice(0, 60);
  if (changes.email !== undefined) {
    const mail = String(changes.email).trim().toLowerCase();
    if (mail && !EMAIL_RE.test(mail)) throw httpError(400, "That email address doesn't look right.");
    set.email = mail || undefined;
  }
  const self = actingUser.kind === 'console' && actingUser.id === String(u._id);
  if (changes.role !== undefined) {
    if (!ROLES.includes(changes.role)) throw httpError(400, `Role must be one of: ${ROLES.join(', ')}.`);
    if (self && changes.role !== 'admin') throw httpError(400, "You can't remove your own admin role.");
    if (changes.role !== 'admin') await guardLastAdmin(u, 'change this role');
    set.role = changes.role;
  }
  if (changes.active !== undefined) {
    if (self && !changes.active) throw httpError(400, "You can't disable your own account.");
    if (!changes.active) await guardLastAdmin(u, 'disable this account');
    set.active = Boolean(changes.active);
  }
  await col().updateOne({ _id: u._id }, { $set: set });
  return publicUser({ ...u, ...set });
}

async function resetPassword(id) {
  const u = await byId(id);
  if (!u) throw httpError(404, 'No such account.');
  const password = tempPassword();
  await col().updateOne({ _id: u._id }, { $set: { passwordHash: await bcrypt.hash(password, BCRYPT_ROUNDS), mustChangePassword: true } });
  return { user: publicUser(u), tempPassword: password };
}

async function resetTwoFactor(id) {
  const u = await byId(id);
  if (!u) throw httpError(404, 'No such account.');
  await col().updateOne({ _id: u._id }, { $set: { twoFactor: { enabled: false, lastStep: 0 } } });
  return publicUser(u);
}

async function remove(id, actingUser) {
  const u = await byId(id);
  if (!u) throw httpError(404, 'No such account.');
  if (actingUser.kind === 'console' && actingUser.id === String(u._id)) throw httpError(400, "You can't delete your own account.");
  await guardLastAdmin(u, 'delete this account');
  await col().deleteOne({ _id: u._id });
  return publicUser(u);
}

/**
 * Sign this account out of every device (after disable / delete / resets,
 * or the Users app's "Sign out everywhere"). Returns how many sessions ended.
 */
async function revokeSessions(id) {
  const r = await db.getClient().db().collection('consoleSessions').deleteMany({ 'session.user.kind': 'console', 'session.user.id': String(id) });
  return r.deletedCount;
}

// Sign-in related events shown under a person in the Users app.
const SIGN_IN_TYPES = ['console.login.success', 'console.login.failed', 'console.2fa.failed', 'console.2fa.enrolled', 'console.logout', 'console.stepup.failed', 'console.account.password_changed'];

/**
 * A person's recent sign-ins (and failed attempts) — newest first, max `limit`.
 * From the SOC's stored events (kept SOC_EVENT_RETENTION_DAYS) when the SOC
 * is on; otherwise from the audit log's in-memory history (since the last
 * restart).
 */
async function signIns(id, { limit = 25 } = {}) {
  const u = await byId(id);
  if (!u) throw httpError(404, 'No such account.');
  const config = require('../config/env');
  if (config.soc.enabled) {
    const rows = await db
      .getClient()
      .db()
      .collection('socEvents')
      .find({ source: 'console', user: u.username, type: { $in: SIGN_IN_TYPES } }, { projection: { t: 1, type: 1, srcip: 1, message: 1 } })
      .sort({ t: -1 })
      .limit(limit)
      .toArray();
    return { from: 'soc', items: rows.map((r) => ({ t: r.t, type: r.type, ip: r.srcip || null, message: r.message || '' })) };
  }
  const audit = require('../utils/audit');
  const items = audit
    .recent(2000)
    .filter((e) => e.srcuser === u.username && SIGN_IN_TYPES.includes(e.event))
    .slice(0, limit)
    .map((e) => ({ t: e.timestamp, type: e.event, ip: e.srcip || null, message: e.message || '' }));
  return { from: 'memory', items };
}

/** Change a password: rules + "different from the current one". */
async function setPassword(u, newPassword, { clearMustChange = true } = {}) {
  const res = passwordPolicy.check(newPassword, { username: u.username, email: u.email, displayName: u.displayName });
  if (!res.ok) throw httpError(400, `Choose a stronger password: ${res.problems.join(' · ')}`, 'WEAK_PASSWORD');
  if (await bcrypt.compare(String(newPassword), u.passwordHash)) throw httpError(400, 'Choose a password different from the current one.', 'WEAK_PASSWORD');
  await col().updateOne({ _id: u._id }, { $set: { passwordHash: await bcrypt.hash(String(newPassword), BCRYPT_ROUNDS), ...(clearMustChange ? { mustChangePassword: false } : {}) } });
}

module.exports = { ROLES, list, byId, byLogin, create, createFromSetup, update, resetPassword, resetTwoFactor, remove, revokeSessions, signIns, setPassword, publicUser, col };
