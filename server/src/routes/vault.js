/**
 * =============================================================================
 * routes/vault.js — The Vault app: employee passwords + 2FA secrets — ADMINS ONLY
 * =============================================================================
 * END-TO-END ENCRYPTED: the browser encrypts every entry (AES-256-GCM, key
 * derived from the vault master password with PBKDF2-SHA256) BEFORE it is
 * sent. This server only ever stores and returns { iv, ct } blobs — it never
 * sees a password, a 2FA secret, a website or an employee name, and it never
 * sees the master password or the key. A database dump is useless without
 * the master password.
 *
 * THE LOCK (on top of Behemoth sign-in):
 *   Unlocking needs a "Behemoth server actions" code (the same authenticator entry
 *   as the Deploy center) — checked by the ROOT ops helper (POST /verify),
 *   which Behemoth process can't fake. A good code opens the vault for
 *   this sign-in session for UNLOCK_MS, extended by each vault request (sliding);
 *   POST /lock or idle closes it. Locked → every data route answers 423.
 *   Then the browser needs the master password to decrypt anything.
 *
 *   GET    /api/vault              { setUp, unlocked, needsCode, until }
 *   POST   /api/vault/unlock       { code }  → { meta: { salt, iterations, check } }
 *   POST   /api/vault/setup        { code, salt, iterations, check } (first time only)
 *   POST   /api/vault/lock
 *   GET    /api/vault/items        [{ id, iv, ct, updatedAt }]
 *   POST   /api/vault/items        { iv, ct } → { id }
 *   PUT    /api/vault/items/:id    { iv, ct }
 *   DELETE /api/vault/items/:id
 *
 * Collections: vaultMeta (one doc, _id 'meta'), vaultItems. Audited (ids
 * only — there's nothing readable to log).
 * =============================================================================
 */

const express = require('express');
const { ObjectId } = require('mongodb');
const { requireAdmin } = require('../middleware/auth');
const config = require('../config/env');
const db = require('../config/db');
const audit = require('../utils/audit');
const ops = require('../services/ops');

const router = express.Router();
const UNLOCK_MS = 10 * 60_000; // sliding: each vault request extends it
const meta = () => db.getClient().db().collection('vaultMeta');
const items = () => db.getClient().db().collection('vaultItems');
const fail = (status, message, code) => Object.assign(new Error(message), { status, code });
const wrap = (fn) => (req, res, next) => Promise.resolve(fn(req, res)).catch((err) => (err.status ? res.status(err.status).json({ error: err.message, code: err.code }) : next(err)));

// base64 text of a sane size (blobs from the browser — never parsed here)
const B64 = /^[A-Za-z0-9+/]+={0,2}$/;
function blob(b, maxLen = 200_000) {
  const iv = String(b?.iv || '');
  const ct = String(b?.ct || '');
  if (!B64.test(iv) || iv.length > 32 || !B64.test(ct) || ct.length > maxLen) throw fail(400, 'Bad encrypted data.');
  return { iv, ct };
}

/** The server code — via the root helper. Dev mode (no helper, DEV_SKIP_SECURITY_PROMPTS) skips it. */
async function checkServerCode(req, code) {
  if (config.devSkipSecurityPrompts && !ops.helperUp()) return;
  const clean = String(code || '').replace(/\s/g, '');
  if (!/^\d{6}$/.test(clean)) throw fail(400, 'Enter the 6-digit "Behemoth server actions" code.');
  try {
    await ops.helper('POST', '/verify', { json: { code: clean }, user: req.session.user.username });
  } catch (err) {
    audit.event('console.vault.refused', req, { message: `vault unlock refused: ${err.message}`, severity: 'medium' });
    throw err;
  }
}

// Unlocks live in THIS process's memory, keyed by session id — not in the
// session itself: a request running at the same time as Lock could save the
// session back and undo the lock. A console restart locks every vault.
const unlocks = new Map(); // sessionID → unlocked-until (ms)
const until = (req) => unlocks.get(req.sessionID) || 0;
const isUnlocked = (req) => until(req) > Date.now();
const openFor = (req) => unlocks.set(req.sessionID, Date.now() + UNLOCK_MS);
const lockFor = (req) => unlocks.delete(req.sessionID);
setInterval(() => {
  const now = Date.now();
  for (const [id, t] of unlocks) if (t <= now) unlocks.delete(id);
}, 60_000).unref();

function requireUnlocked(req, res, next) {
  if (!isUnlocked(req)) return res.status(423).json({ error: 'The vault is locked.', code: 'VAULT_LOCKED' });
  openFor(req); // sliding
  return next();
}

router.use(requireAdmin);

router.get(
  '/',
  wrap(async (req, res) => {
    const m = await meta().findOne({ _id: 'meta' }, { projection: { _id: 1 } });
    res.json({ setUp: Boolean(m), unlocked: isUnlocked(req), until: isUnlocked(req) ? until(req) : null, needsCode: !(config.devSkipSecurityPrompts && !ops.helperUp()) });
  }),
);

router.post(
  '/setup',
  wrap(async (req, res) => {
    if (await meta().findOne({ _id: 'meta' })) throw fail(409, 'The vault is already set up.');
    const salt = String(req.body?.salt || '');
    const iterations = Number(req.body?.iterations);
    if (!B64.test(salt) || salt.length < 16 || salt.length > 64 || !Number.isInteger(iterations) || iterations < 100_000 || iterations > 5_000_000) throw fail(400, 'Bad vault settings.');
    const check = blob(req.body?.check, 1000);
    await checkServerCode(req, req.body?.code);
    await meta().insertOne({ _id: 'meta', salt, iterations, check, createdAt: new Date(), by: req.session.user.username });
    openFor(req);
    audit.event('console.vault.setup', req, { message: 'vault created' });
    res.json({ ok: true });
  }),
);

router.post(
  '/unlock',
  wrap(async (req, res) => {
    const m = await meta().findOne({ _id: 'meta' });
    if (!m) throw fail(404, 'The vault is not set up yet.', 'NOT_SET_UP');
    await checkServerCode(req, req.body?.code);
    openFor(req);
    audit.event('console.vault.unlock', req, { message: 'vault unlocked' });
    res.json({ meta: { salt: m.salt, iterations: m.iterations, check: m.check } });
  }),
);

router.post('/lock', (req, res) => {
  lockFor(req);
  res.json({ ok: true });
});

router.get(
  '/items',
  requireUnlocked,
  wrap(async (_req, res) => {
    const list = await items().find({}).sort({ createdAt: 1 }).limit(5000).toArray();
    res.json({ items: list.map((i) => ({ id: String(i._id), iv: i.iv, ct: i.ct, updatedAt: i.updatedAt })) });
  }),
);

router.post(
  '/items',
  requireUnlocked,
  wrap(async (req, res) => {
    const now = new Date();
    const r = await items().insertOne({ ...blob(req.body), createdAt: now, updatedAt: now, by: req.session.user.username });
    audit.event('console.vault.add', req, { target: String(r.insertedId), message: 'vault entry added' });
    res.json({ id: String(r.insertedId) });
  }),
);

const oid = (id) => {
  if (!ObjectId.isValid(id)) throw fail(400, 'Bad id.');
  return new ObjectId(id);
};

router.put(
  '/items/:id',
  requireUnlocked,
  wrap(async (req, res) => {
    const r = await items().updateOne({ _id: oid(req.params.id) }, { $set: { ...blob(req.body), updatedAt: new Date(), by: req.session.user.username } });
    if (!r.matchedCount) throw fail(404, 'Entry not found.');
    audit.event('console.vault.edit', req, { target: req.params.id, message: 'vault entry edited' });
    res.json({ ok: true });
  }),
);

router.delete(
  '/items/:id',
  requireUnlocked,
  wrap(async (req, res) => {
    const r = await items().deleteOne({ _id: oid(req.params.id) });
    if (!r.deletedCount) throw fail(404, 'Entry not found.');
    audit.event('console.vault.delete', req, { target: req.params.id, message: 'vault entry deleted' });
    res.json({ ok: true });
  }),
);

module.exports = router;
