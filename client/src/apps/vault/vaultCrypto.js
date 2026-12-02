/**
 * =============================================================================
 * apps/vault/vaultCrypto.js — End-to-end encryption + 2FA codes for the Vault
 * =============================================================================
 * Everything here runs IN THE BROWSER (Web Crypto). The server never sees the
 * master password, the key, or any entry in plain text.
 *
 *   deriveKey(password, saltB64, iterations)  PBKDF2-SHA256 → AES-256-GCM key
 *                                             (non-extractable: it can't be
 *                                             read back out, only used)
 *   seal(key, obj)   → { iv, ct }   JSON → AES-GCM (random 12-byte IV each time)
 *   open(key, blob)  → obj          throws if the key is wrong / data changed
 *   makeCheck / testCheck           a known value sealed at setup, so a wrong
 *                                   master password is spotted at once
 *   totpNow(secret)  → { code, left }   RFC 6238 (SHA-1, 6 digits, 30 s —
 *                                       what Google/Microsoft/2FAS use), or
 *                                       the digits/period/algorithm from an
 *                                       otpauth:// link
 *   parseOtpauth(text)  otpauth://totp/… → { secret, issuer, account, … }
 * =============================================================================
 */

const enc = new TextEncoder();
const dec = new TextDecoder();
export const ITERATIONS = 600_000; // OWASP 2023+ guidance for PBKDF2-SHA256
const CHECK_TEXT = 'behemoth-vault-check-v1';

const toB64 = (buf) => {
  const bytes = new Uint8Array(buf);
  let s = '';
  for (let i = 0; i < bytes.length; i++) s += String.fromCharCode(bytes[i]);
  return btoa(s);
};
const fromB64 = (b64) => Uint8Array.from(atob(b64), (c) => c.charCodeAt(0));

export const newSalt = () => toB64(crypto.getRandomValues(new Uint8Array(16)));

export async function deriveKey(password, saltB64, iterations) {
  const base = await crypto.subtle.importKey('raw', enc.encode(password), 'PBKDF2', false, ['deriveKey']);
  return crypto.subtle.deriveKey({ name: 'PBKDF2', hash: 'SHA-256', salt: fromB64(saltB64), iterations }, base, { name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt']);
}

export async function seal(key, obj) {
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const ct = await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, key, enc.encode(JSON.stringify(obj)));
  return { iv: toB64(iv), ct: toB64(ct) };
}

export async function open(key, blob) {
  const pt = await crypto.subtle.decrypt({ name: 'AES-GCM', iv: fromB64(blob.iv) }, key, fromB64(blob.ct));
  return JSON.parse(dec.decode(pt));
}

export const makeCheck = (key) => seal(key, { check: CHECK_TEXT });
export async function testCheck(key, blob) {
  try {
    return (await open(key, blob))?.check === CHECK_TEXT;
  } catch {
    return false; // wrong master password
  }
}

// -----------------------------------------------------------------------------
// 2FA (TOTP) codes
// -----------------------------------------------------------------------------
const B32 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
export function base32Decode(text) {
  const clean = String(text).toUpperCase().replace(/[\s=-]/g, '');
  let bits = 0;
  let value = 0;
  const out = [];
  for (const ch of clean) {
    const idx = B32.indexOf(ch);
    if (idx < 0) throw new Error('A 2FA secret key only has the letters A–Z and the digits 2–7.');
    value = (value << 5) | idx;
    bits += 5;
    if (bits >= 8) {
      out.push((value >>> (bits - 8)) & 255);
      bits -= 8;
    }
  }
  return new Uint8Array(out);
}

export const validSecret = (s) => {
  try {
    return base32Decode(s).length >= 10;
  } catch {
    return false;
  }
};

/** otpauth://totp/Issuer:account?secret=…&issuer=… → fields (null if not a link). */
export function parseOtpauth(text) {
  const t = String(text || '').trim();
  if (!/^otpauth:\/\/totp\//i.test(t)) return null;
  try {
    const u = new URL(t);
    const label = decodeURIComponent(u.pathname.replace(/^\/+/, ''));
    const [maybeIssuer, account] = label.includes(':') ? label.split(':') : ['', label];
    return {
      secret: (u.searchParams.get('secret') || '').toUpperCase(),
      issuer: u.searchParams.get('issuer') || maybeIssuer || '',
      account: (account || '').trim(),
      digits: Number(u.searchParams.get('digits')) || 6,
      period: Number(u.searchParams.get('period')) || 30,
      algorithm: (u.searchParams.get('algorithm') || 'SHA1').toUpperCase(),
    };
  } catch {
    return null;
  }
}

const ALGOS = { SHA1: 'SHA-1', SHA256: 'SHA-256', SHA512: 'SHA-512' };

export async function totpNow(secret, { digits = 6, period = 30, algorithm = 'SHA1' } = {}) {
  const now = Date.now() / 1000;
  const counter = Math.floor(now / period);
  const msg = new ArrayBuffer(8);
  const view = new DataView(msg);
  view.setUint32(0, Math.floor(counter / 2 ** 32));
  view.setUint32(4, counter >>> 0);
  const key = await crypto.subtle.importKey('raw', base32Decode(secret), { name: 'HMAC', hash: ALGOS[algorithm] || 'SHA-1' }, false, ['sign']);
  const h = new Uint8Array(await crypto.subtle.sign('HMAC', key, msg));
  const o = h[h.length - 1] & 15;
  const bin = ((h[o] & 127) << 24) | (h[o + 1] << 16) | (h[o + 2] << 8) | h[o + 3];
  return { code: String(bin % 10 ** digits).padStart(digits, '0'), left: Math.ceil(period - (now % period)), period };
}
