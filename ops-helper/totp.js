/**
 * =============================================================================
 * ops-helper/totp.js — Check 6-digit codes (RFC 6238) for the ops helper
 * =============================================================================
 * A copy of server/src/utils/totp.js. The ops helper is copied to the
 * root-owned /opt/behemoth-ops on every deploy and must not load anything
 * from Behemoth's own (unprivileged) folder, so it
 * carries its own copy. Used to check the "Behemoth server actions" code — a
 * secret ONLY root can read (/etc/behemoth/ops-totp).
 *
 *   totp.verify(secret, '123456', { afterStep: user.twoFactor.lastStep })
 *     → the matched time step (number) or null
 *
 * Accepts the current 30 s step ±1 (phone clock drift) and REFUSES any step
 * at or before `afterStep`, so a used code can't be replayed.
 * =============================================================================
 */

const crypto = require('node:crypto');

const STEP_SECONDS = 30;
const DIGITS = 6;
const BASE32 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';

/** Bytes → base32 text (RFC 4648, no padding — what authenticator apps expect). */
function base32Encode(buf) {
  let bits = 0;
  let value = 0;
  let out = '';
  for (const byte of buf) {
    value = (value << 8) | byte;
    bits += 8;
    while (bits >= 5) {
      out += BASE32[(value >>> (bits - 5)) & 31];
      bits -= 5;
    }
  }
  if (bits > 0) out += BASE32[(value << (5 - bits)) & 31];
  return out;
}

/** A new random secret: 20 bytes (160 bits, the RFC's recommended size) as base32. */
const generateSecret = () => base32Encode(crypto.randomBytes(20));

/** The otpauth:// link the QR code holds (Google's Key Uri Format). */
function otpauthUri({ secret, account, issuer }) {
  const label = encodeURIComponent(`${issuer}:${account}`);
  const params = new URLSearchParams({ secret, issuer, algorithm: 'SHA1', digits: String(DIGITS), period: String(STEP_SECONDS) });
  return `otpauth://totp/${label}?${params.toString()}`;
}

/** base32 text → bytes (ignores spaces, padding and case). */
function base32Decode(text) {
  const clean = String(text).toUpperCase().replace(/[\s=]/g, '');
  let bits = 0;
  let value = 0;
  const out = [];
  for (const ch of clean) {
    const idx = BASE32.indexOf(ch);
    if (idx === -1) throw new Error('Invalid base32 character');
    value = (value << 5) | idx;
    bits += 5;
    if (bits >= 8) {
      out.push((value >>> (bits - 8)) & 255);
      bits -= 8;
    }
  }
  return Buffer.from(out);
}

/** The time step number for a moment (default: now). */
function stepAt(ms = Date.now()) {
  return Math.floor(ms / 1000 / STEP_SECONDS);
}

/** The code for one time step (HOTP, RFC 4226 §5.3). */
function codeAt(secret, step) {
  const counter = Buffer.alloc(8);
  counter.writeBigUInt64BE(BigInt(step));
  const hmac = crypto.createHmac('sha1', base32Decode(secret)).update(counter).digest();
  const offset = hmac[hmac.length - 1] & 0x0f;
  const bin = ((hmac[offset] & 0x7f) << 24) | (hmac[offset + 1] << 16) | (hmac[offset + 2] << 8) | hmac[offset + 3];
  return String(bin % 10 ** DIGITS).padStart(DIGITS, '0');
}

/**
 * Check a code someone typed.
 * @returns {number|null} the matched time step, or null (wrong / reused / malformed)
 */
function verify(secret, code, { window = 1, afterStep = 0, now = Date.now() } = {}) {
  const typed = String(code || '').replace(/\s+/g, '');
  if (!/^\d{6}$/.test(typed)) return null;
  const current = stepAt(now);
  for (let delta = -window; delta <= window; delta += 1) {
    const step = current + delta;
    if (step <= afterStep) continue; // already used (replay)
    // Constant-time compare: no timing hints about which digits were right.
    if (crypto.timingSafeEqual(Buffer.from(codeAt(secret, step)), Buffer.from(typed))) return step;
  }
  return null;
}

module.exports = { verify, codeAt, stepAt, generateSecret, otpauthUri };
