#!/usr/bin/env node
/**
 * =============================================================================
 * setup/setupServer.js — The browser setup wizard's server (GUI install)
 * =============================================================================
 * `sudo ./install.sh --gui` installs the packages, then starts THIS small
 * server (as the unprivileged "behemoth" user) and prints a one-time SETUP
 * TOKEN. The person opens https://<server>:8443 in a browser, enters the
 * token, and answers four questions:
 *
 *   1. Database   local (install.sh installs MongoDB here) or remote (a URI
 *                 — tested right here: it must connect, and a remote one
 *                 must use TLS)
 *   2. Admin      username / email / name / password (the normal password
 *                 rules), then 2FA: a QR code + the first code (so the
 *                 admin can sign in the moment install finishes)
 *   3. Address    a domain (+ email for Let's Encrypt, optional Cloudflare
 *                 Access) or "IP only" (self-signed certificate)
 *   4. Finish     the answers are written to answers.json — and from here
 *                 the browser just shows install.sh's progress
 *
 * PRIVILEGE SPLIT: this server does NO root work at all. It only collects
 * and checks answers. install.sh (root, still running in the terminal)
 * waits for answers.json, re-checks every value itself, and does the root
 * work (MongoDB, certificates, deploy). It reports progress in status.json,
 * which this server only reads.
 *
 * Files (BEHEMOTH_SETUP_DIR, made by install.sh):
 *   token.json    { sha256, expiresAt } — the token itself is never stored
 *   answers.json  written HERE once, 0600 (password: a bcrypt HASH; 2FA
 *                 secret: sealed with BEHEMOTH_2FA_KEY, like the server does)
 *   status.json   written by install.sh: { steps: [{ name, state, detail }],
 *                 done, url, error }
 *   cert.pem / key.pem   the temporary self-signed HTTPS certificate
 *
 * Settings (environment, set by install.sh):
 *   BEHEMOTH_SETUP_DIR, BEHEMOTH_SETUP_PORT (8443), BEHEMOTH_2FA_KEY,
 *   BEHEMOTH_CLIENT_DIST (the built client), BEHEMOTH_SETUP_HTTP=true —
 *   plain HTTP on 127.0.0.1 (local development / tests ONLY).
 *
 * Safety: every /api/setup call except /info needs the token (header
 * X-Setup-Token); 10 wrong tokens lock it for 15 minutes; the token expires
 * (60 min); after Finish nothing can be changed any more. It never loads
 * config/env.js or connects to Behemoth's database.
 * =============================================================================
 */

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const https = require('node:https');
const crypto = require('node:crypto');
const express = require('express');
const helmet = require('helmet');
const bcrypt = require('bcryptjs');
const QRCode = require('qrcode');
const { MongoClient } = require('mongodb');
const totp = require('../utils/totp');
const passwordPolicy = require('../utils/passwordPolicy');
const mongoUri = require('../utils/mongoUri');
const { makeBox } = require('../utils/secretBox');
const { NAME_RE, NAME_HELP, EMAIL_RE } = require('../utils/accountRules');

const DIR = path.resolve(process.env.BEHEMOTH_SETUP_DIR || '/var/lib/behemoth/setup');
const PORT = Number(process.env.BEHEMOTH_SETUP_PORT) || 8443;
const PLAIN_HTTP = process.env.BEHEMOTH_SETUP_HTTP === 'true';
const CLIENT_DIST = path.resolve(process.env.BEHEMOTH_CLIENT_DIST || path.join(__dirname, '..', '..', '..', 'client', 'dist'));
const KEY_HEX = String(process.env.BEHEMOTH_2FA_KEY || '').trim();
const ISSUER = 'Behemoth';
const BCRYPT_ROUNDS = 12;
const file = (name) => path.join(DIR, name);

if (!/^[0-9a-fA-F]{64}$/.test(KEY_HEX)) {
  console.error('setup: BEHEMOTH_2FA_KEY (64 hex characters) is required — install.sh sets it.');
  process.exit(1);
}
const box = makeBox(KEY_HEX);
const log = (msg) => console.log(`${new Date().toISOString()} setup: ${msg}`);
const httpError = (status, message, code) => Object.assign(new Error(message), { status, code });

// -----------------------------------------------------------------------------
// The token (sha256 + expiry in token.json — install.sh made it)
// -----------------------------------------------------------------------------
function tokenInfo() {
  try {
    const t = JSON.parse(fs.readFileSync(file('token.json'), 'utf8'));
    return { sha256: String(t.sha256 || ''), expiresAt: Number(t.expiresAt) || 0 };
  } catch {
    return null;
  }
}

// Wrong tokens: 10 within 15 minutes → locked for 15 minutes (per process —
// the whole setup is one short session).
let wrong = [];
let lockedUntil = 0;
function checkToken(given) {
  if (Date.now() < lockedUntil) throw httpError(429, 'Too many wrong tokens — wait 15 minutes.', 'LOCKED');
  const info = tokenInfo();
  if (!info?.sha256) throw httpError(503, 'Setup is not open (no token) — run install.sh --gui again.', 'NO_TOKEN');
  if (Date.now() > info.expiresAt) throw httpError(403, 'The setup token has expired — run install.sh --gui again for a new one.', 'EXPIRED');
  const got = crypto.createHash('sha256').update(String(given || '').trim()).digest();
  const want = Buffer.from(info.sha256, 'hex');
  if (want.length !== got.length || !crypto.timingSafeEqual(got, want)) {
    wrong = [...wrong.filter((t) => Date.now() - t < 15 * 60_000), Date.now()];
    if (wrong.length >= 10) lockedUntil = Date.now() + 15 * 60_000;
    throw httpError(401, 'Wrong setup token.', 'BAD_TOKEN');
  }
}

// -----------------------------------------------------------------------------
// The answers (in memory until Finish)
// -----------------------------------------------------------------------------
const answers = { database: null, admin: null, address: null };
let pendingAdmin = null; // { username, email, name, passwordHash, secret } until the 2FA code is checked
const finished = () => fs.existsSync(file('answers.json'));

/** Test a remote MongoDB: connect + ping within 8 s. */
async function testMongo(uri) {
  const client = new MongoClient(uri, { serverSelectionTimeoutMS: 8000, connectTimeoutMS: 8000, appName: 'behemoth-setup' });
  try {
    await client.connect();
    await client.db().command({ ping: 1 });
    return client.db().databaseName;
  } finally {
    await client.close().catch(() => {});
  }
}

const DOMAIN_RE = /^(?=.{4,253}$)([a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/;

// -----------------------------------------------------------------------------
// The app
// -----------------------------------------------------------------------------
const app = express();
app.disable('x-powered-by');
app.use(
  helmet({
    contentSecurityPolicy: {
      directives: { defaultSrc: ["'self'"], scriptSrc: ["'self'"], styleSrc: ["'self'", "'unsafe-inline'"], imgSrc: ["'self'", 'data:', 'blob:'], connectSrc: ["'self'"], frameAncestors: ["'none'"], objectSrc: ["'none'"], baseUri: ["'self'"], formAction: ["'self'"] },
    },
    crossOriginEmbedderPolicy: false,
  }),
);
app.use('/api', (_req, res, next) => {
  res.set('Cache-Control', 'no-store');
  next();
});
app.use(express.json({ limit: '64kb' }));

const wrap = (fn) => async (req, res) => {
  try {
    res.json(await fn(req));
  } catch (err) {
    if (!err.status) log(`error: ${err.stack || err.message}`);
    res.status(err.status || 500).json({ error: err.status ? err.message : 'Something went wrong.', code: err.code });
  }
};
/** Token check + "already finished" check for every changing call. */
const guarded = (fn, { allowAfterFinish = false } = {}) =>
  wrap(async (req) => {
    checkToken(req.get('x-setup-token'));
    if (!allowAfterFinish && finished()) throw httpError(409, 'Setup is already finished — nothing can be changed here any more.', 'FINISHED');
    return fn(req);
  });

// The client asks this first: "are we in setup mode?" (the normal server
// answers 404 here, so the client shows the normal sign-in instead).
app.get(
  '/api/setup/info',
  wrap(async () => ({ mode: 'setup', finished: finished(), expiresAt: tokenInfo()?.expiresAt || 0, hostname: os.hostname() })),
);

app.post('/api/setup/token', guarded(async () => ({ ok: true, answers: publicAnswers() }), { allowAfterFinish: true }));

app.post(
  '/api/setup/database',
  guarded(async (req) => {
    const mode = req.body?.mode;
    if (mode === 'local') {
      answers.database = { mode: 'local' };
      return { ok: true, note: 'install.sh installs MongoDB on this server (bound to 127.0.0.1, password-protected).' };
    }
    if (mode !== 'remote') throw httpError(400, 'Pick local or remote.');
    const uri = String(req.body?.uri || '').trim();
    if (!mongoUri.looksValid(uri)) throw httpError(400, 'That is not a MongoDB connection string (mongodb://… or mongodb+srv://…).');
    if (mongoUri.insecureRemote(uri)) throw httpError(400, 'That remote database has no TLS — use mongodb+srv://… or add tls=true. (Passwords and 2FA secrets would cross the network unencrypted.)');
    let dbName;
    try {
      dbName = await testMongo(uri);
    } catch (err) {
      throw httpError(400, `Couldn't connect: ${String(err.message).slice(0, 200)}`);
    }
    answers.database = { mode: 'remote', uri };
    log(`remote database OK: ${mongoUri.redact(uri)}`);
    return { ok: true, note: `Connected (database "${dbName}").` };
  }),
);

app.post(
  '/api/setup/admin',
  guarded(async (req) => {
    const b = req.body || {};
    const username = String(b.username || '').trim().toLowerCase();
    const email = String(b.email || '').trim().toLowerCase();
    const name = String(b.name || '').trim().slice(0, 60);
    if (!NAME_RE.test(username)) throw httpError(400, NAME_HELP);
    if (email && !EMAIL_RE.test(email)) throw httpError(400, "That email address doesn't look right.");
    const pw = String(b.password || '');
    const check = passwordPolicy.check(pw, { username, email, displayName: name });
    if (!check.ok) throw httpError(400, `Choose a stronger password: ${check.problems.join(' · ')}`);
    // A fresh 2FA secret each time this step is (re)done.
    const secret = totp.generateSecret();
    pendingAdmin = { username, email, name, passwordHash: await bcrypt.hash(pw, BCRYPT_ROUNDS), secret };
    const uri = totp.otpauthUri({ secret, account: username, issuer: ISSUER });
    const qrSvg = await QRCode.toString(uri, { type: 'svg', margin: 1, errorCorrectionLevel: 'M' });
    return { enroll: { qrSvg, secret: secret.replace(/(.{4})/g, '$1 ').trim(), account: username, issuer: ISSUER } };
  }),
);

app.post(
  '/api/setup/admin/verify',
  guarded(async (req) => {
    if (!pendingAdmin) throw httpError(400, 'Enter the admin details first.');
    const step = totp.verify(pendingAdmin.secret, req.body?.code);
    if (step === null) throw httpError(400, "That code doesn't match — check the entry you just added and try the current code.");
    const { secret, ...rest } = pendingAdmin;
    // Sealed exactly like services/consoleUsers.js does, so the server can
    // open it; lastStep stops this same code being reused at sign-in.
    answers.admin = { ...rest, twoFactorSecret: box.seal(secret), lastStep: step };
    pendingAdmin = null;
    return { ok: true };
  }),
);

app.post(
  '/api/setup/address',
  guarded(async (req) => {
    const b = req.body || {};
    if (b.mode === 'ip') {
      answers.address = { mode: 'ip' };
      return { ok: true };
    }
    if (b.mode !== 'domain') throw httpError(400, 'Pick a domain or IP only.');
    const domain = String(b.domain || '').trim().toLowerCase().replace(/\.$/, '');
    const email = String(b.email || '').trim().toLowerCase();
    if (!DOMAIN_RE.test(domain)) throw httpError(400, 'Enter a domain like behemoth.example.com.');
    if (!EMAIL_RE.test(email)) throw httpError(400, "Let's Encrypt needs an email address (expiry warnings).");
    const cfTeam = String(b.cfTeam || '').trim().replace(/^https?:\/\//, '').replace(/\/$/, '');
    const cfAud = String(b.cfAud || '').trim();
    if (Boolean(cfTeam) !== Boolean(cfAud)) throw httpError(400, 'Cloudflare Access needs BOTH the team domain and the AUD tag (or neither).');
    if (cfTeam && !/^[a-z0-9-]+\.cloudflareaccess\.com$/.test(cfTeam)) throw httpError(400, 'The team domain looks like yourteam.cloudflareaccess.com.');
    if (cfAud && !/^[0-9a-f]{32,128}$/.test(cfAud)) throw httpError(400, 'The AUD tag is a long hex string.');
    answers.address = { mode: 'domain', domain, email, ...(cfTeam ? { cfTeam, cfAud } : {}) };
    return { ok: true };
  }),
);

/** What's been answered so far (never the hash / secret / database password). */
function publicAnswers() {
  return {
    database: answers.database && { mode: answers.database.mode, uri: answers.database.uri ? mongoUri.redact(answers.database.uri) : undefined },
    admin: answers.admin && { username: answers.admin.username, email: answers.admin.email, name: answers.admin.name },
    address: answers.address,
  };
}

app.post(
  '/api/setup/finish',
  guarded(async () => {
    const missing = Object.entries(answers)
      .filter(([, v]) => !v)
      .map(([k]) => k);
    if (missing.length) throw httpError(400, `Still to do: ${missing.join(', ')}.`);
    const text = JSON.stringify({ version: 1, at: new Date().toISOString(), ...answers }, null, 2);
    // Atomic, 0600: install.sh only ever sees a complete file.
    const tmp = file(`.answers.${process.pid}.tmp`);
    fs.writeFileSync(tmp, text, { mode: 0o600 });
    fs.renameSync(tmp, file('answers.json'));
    log('answers saved — install.sh takes over');
    return { ok: true };
  }),
);

// install.sh's progress (read-only here). Token-protected: it can name the
// domain / admin.
app.get(
  '/api/setup/progress',
  guarded(
    async () => {
      try {
        return JSON.parse(fs.readFileSync(file('status.json'), 'utf8'));
      } catch {
        return { steps: [], done: false };
      }
    },
    { allowAfterFinish: true },
  ),
);

app.use('/api', (_req, res) => res.status(404).json({ error: 'Not found' }));

// The built client: the same app as always — it sees /api/setup/info and
// shows the wizard instead of the sign-in page.
app.use(express.static(CLIENT_DIST, { index: false, maxAge: '1h' }));
app.get('/{*splat}', (_req, res) => {
  res.set('Cache-Control', 'no-cache');
  res.sendFile(path.join(CLIENT_DIST, 'index.html'));
});

// -----------------------------------------------------------------------------
// Listen: HTTPS with install.sh's self-signed certificate (the browser warns
// once — install.sh prints the certificate's fingerprint to compare), or
// plain HTTP on 127.0.0.1 for local development.
// -----------------------------------------------------------------------------
const server = PLAIN_HTTP
  ? http.createServer(app).listen(PORT, '127.0.0.1')
  : https.createServer({ cert: fs.readFileSync(file('cert.pem')), key: fs.readFileSync(file('key.pem')) }, app).listen(PORT, '0.0.0.0');
server.on('listening', () => log(`listening on ${PLAIN_HTTP ? 'http://127.0.0.1' : 'https://0.0.0.0'}:${PORT}`));
server.on('error', (err) => {
  console.error(`setup: can't listen on port ${PORT}: ${err.message}`);
  process.exit(1);
});
for (const sig of ['SIGINT', 'SIGTERM']) process.on(sig, () => server.close(() => process.exit(0)));
