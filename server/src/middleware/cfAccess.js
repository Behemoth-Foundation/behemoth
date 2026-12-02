/**
 * =============================================================================
 * middleware/cfAccess.js — Verify the Cloudflare Access token on every request
 * =============================================================================
 * Cloudflare Access (in front of console.<domain>) adds a signed token to
 * every request it lets through: the header Cf-Access-Jwt-Assertion (a JWT,
 * RS256). Nginx only checks the header is THERE; this checks it's REAL:
 *
 *   - signature   verified with Cloudflare's public keys for your team,
 *                 https://<team>.cloudflareaccess.com/cdn-cgi/access/certs
 *                 (cached 1 h; re-fetched when a new key id appears)
 *   - aud         contains your Access application's "Application Audience
 *                 (AUD) Tag"  → BEHEMOTH_CF_ACCESS_AUD
 *   - iss         https://<team>.cloudflareaccess.com → BEHEMOTH_CF_ACCESS_TEAM_DOMAIN
 *   - exp / nbf   not expired, already valid (60 s clock slack)
 *
 * So even someone who reaches the server's IP directly and fakes the header
 * gets nothing. The verified email is kept on the request (req.cfAccessEmail)
 * and written into every audit line (cf_email).
 *
 * Turned on by setting BOTH BEHEMOTH_CF_ACCESS_TEAM_DOMAIN and
 * BEHEMOTH_CF_ACCESS_AUD (Cloudflare Zero Trust → Access → your application). Not
 * set = not checked (local development); the Security window shows which.
 * /api/health is never checked (deploy.sh calls it on 127.0.0.1).
 * =============================================================================
 */

const crypto = require('node:crypto');
const config = require('../config/env');
const log = require('../utils/logger')('cf-access');

const SLACK_SEC = 60;
let jwks = { at: 0, keys: new Map() };
let lastFetchAt = 0;
let lastError = null;

const enabled = () => Boolean(config.cfAccess.teamDomain && config.cfAccess.aud);

const b64url = (s) => Buffer.from(s.replace(/-/g, '+').replace(/_/g, '/'), 'base64');

async function fetchKeys() {
  // At most one fetch per 30 s, even under a flood of bad tokens.
  if (Date.now() - lastFetchAt < 30_000 && jwks.keys.size) return;
  lastFetchAt = Date.now();
  const url = config.cfAccess.certsUrl || `https://${config.cfAccess.teamDomain}/cdn-cgi/access/certs`;
  const res = await fetch(url, { signal: AbortSignal.timeout(8000) });
  if (!res.ok) throw new Error(`certs ${res.status}`);
  const body = await res.json();
  const keys = new Map();
  for (const jwk of body.keys || []) {
    if (jwk.kty === 'RSA' && jwk.kid) keys.set(jwk.kid, crypto.createPublicKey({ key: jwk, format: 'jwk' }));
  }
  if (!keys.size) throw new Error('no RSA keys in the certs response');
  jwks = { at: Date.now(), keys };
  lastError = null;
}

/** Verify a token → its payload, or throw with the reason. */
async function verify(token) {
  const parts = String(token || '').split('.');
  if (parts.length !== 3) throw new Error('missing or malformed token');
  const header = JSON.parse(b64url(parts[0]).toString('utf8'));
  if (header.alg !== 'RS256') throw new Error(`unexpected algorithm ${header.alg}`);
  if (Date.now() - jwks.at > 3600_000 || !jwks.keys.has(header.kid)) await fetchKeys();
  const key = jwks.keys.get(header.kid);
  if (!key) throw new Error('unknown signing key');
  const ok = crypto.verify('RSA-SHA256', Buffer.from(`${parts[0]}.${parts[1]}`), key, b64url(parts[2]));
  if (!ok) throw new Error('bad signature');
  const p = JSON.parse(b64url(parts[1]).toString('utf8'));
  const now = Date.now() / 1000;
  if (typeof p.exp !== 'number' || p.exp + SLACK_SEC < now) throw new Error('token expired');
  if (typeof p.nbf === 'number' && p.nbf - SLACK_SEC > now) throw new Error('token not valid yet');
  const aud = Array.isArray(p.aud) ? p.aud : [p.aud];
  if (!aud.includes(config.cfAccess.aud)) throw new Error('token is for another Access application');
  if (p.iss !== `https://${config.cfAccess.teamDomain}`) throw new Error('token from another Cloudflare team');
  return p;
}

/** Express middleware. */
async function middleware(req, res, next) {
  if (!enabled() || req.path === '/api/health') return next();
  // The header (set by Cloudflare on every request), or Access's own cookie.
  const token = req.get('cf-access-jwt-assertion') || (req.headers.cookie || '').match(/(?:^|;\s*)CF_Authorization=([^;]+)/)?.[1];
  try {
    const p = await verify(token);
    req.cfAccessEmail = p.email || p.common_name || '';
    return next();
  } catch (err) {
    lastError = { at: Date.now(), message: err.message };
    // Lazy require: audit → this file's status() would be a circular require.
    require('../utils/audit').event('console.cfaccess.denied', req, { message: err.message });
    log.warn(`Cloudflare Access token refused (${err.message}) for ${req.method} ${req.originalUrl.split('?')[0]}`);
    if (req.path.startsWith('/api/')) return res.status(403).json({ error: 'Cloudflare Access sign-in required.', code: 'CF_ACCESS' });
    return res.status(403).type('text/plain').send('Cloudflare Access sign-in required. Reload the page to sign in again.');
  }
}

/** For the Security window. */
function status() {
  return {
    enabled: enabled(),
    teamDomain: config.cfAccess.teamDomain || null,
    keysLoaded: jwks.keys.size,
    keysFetchedAt: jwks.at || null,
    lastError,
  };
}

module.exports = { middleware, status, verify };
