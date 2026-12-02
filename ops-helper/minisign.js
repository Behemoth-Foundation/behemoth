/**
 * =============================================================================
 * ops-helper/minisign.js — Check a release's minisign signature (no packages)
 * =============================================================================
 * Behemoth's releases are signed on the publisher's computer with minisign
 * (https://jedisct1.github.io/minisign/ — scripts/release.sh). Before the
 * root ops helper deploys a downloaded release it checks that signature
 * against the public key fixed at install time (/etc/behemoth/release-key.pub,
 * root-owned). This file is that check, in plain Node (crypto: Ed25519 +
 * BLAKE2b-512) — servers don't need the minisign program.
 *
 * Formats (minisign ≥ 0.10):
 *   public key   "untrusted comment: …\n" + base64( "Ed" | key id (8) | public key (32) )
 *   signature    "untrusted comment: …\n"
 *                base64( algo (2) | key id (8) | signature (64) )
 *                "trusted comment: <text>\n"
 *                base64( global signature (64) )
 *   algo "ED" = the signature covers BLAKE2b-512(file) (minisign's default);
 *        "Ed" = the file itself (legacy).
 *   The global signature covers (signature || trusted comment text), so the
 *   trusted comment (we put "behemoth v<version>" in it) can't be changed.
 *
 *   verify({ publicKey, signature, data }) → { keyId, trustedComment }
 *   Throws on anything wrong (bad format, other key, bad signature).
 * =============================================================================
 */

const crypto = require('node:crypto');

// DER header that turns a raw 32-byte Ed25519 public key into SPKI.
const SPKI_ED25519 = Buffer.from('302a300506032b6570032100', 'hex');

const fail = (message) => Object.assign(new Error(message), { status: 400, code: 'BAD_SIGNATURE' });

/** The base64 line after the "untrusted comment:" line. */
function lines(text) {
  return String(text || '')
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean);
}

function parsePublicKey(text) {
  const l = lines(text);
  const b64 = l.find((x) => !x.startsWith('untrusted comment:'));
  const raw = Buffer.from(b64 || '', 'base64');
  if (raw.length !== 42 || raw.subarray(0, 2).toString('latin1') !== 'Ed') throw fail('The release public key is not a minisign Ed25519 key.');
  return { keyId: raw.subarray(2, 10), key: crypto.createPublicKey({ key: Buffer.concat([SPKI_ED25519, raw.subarray(10)]), format: 'der', type: 'spki' }) };
}

function parseSignature(text) {
  const l = lines(text);
  if (l.length < 4 || !l[0].startsWith('untrusted comment:') || !l[2].startsWith('trusted comment:')) throw fail('The release signature file is not in minisign format.');
  const raw = Buffer.from(l[1], 'base64');
  const global = Buffer.from(l[3], 'base64');
  if (raw.length !== 74 || global.length !== 64) throw fail('The release signature has the wrong size.');
  const algo = raw.subarray(0, 2).toString('latin1');
  if (algo !== 'ED' && algo !== 'Ed') throw fail(`Unknown signature algorithm "${algo}".`);
  return { algo, keyId: raw.subarray(2, 10), sig: raw.subarray(10), trustedComment: l[2].slice('trusted comment:'.length).trim(), global };
}

function verify({ publicKey, signature, data }) {
  const pk = parsePublicKey(publicKey);
  const s = parseSignature(signature);
  if (!pk.keyId.equals(s.keyId)) throw fail('The release was signed with a DIFFERENT key than this server trusts.');
  const message = s.algo === 'ED' ? crypto.createHash('blake2b512').update(data).digest() : data;
  if (!crypto.verify(null, message, pk.key, s.sig)) throw fail('The release signature does NOT match the file (tampered or corrupted download).');
  // The trusted comment is signed too (global signature over sig || comment).
  if (!crypto.verify(null, Buffer.concat([s.sig, Buffer.from(s.trustedComment, 'utf8')]), pk.key, s.global)) throw fail('The trusted comment in the signature was changed.');
  return { keyId: Buffer.from(s.keyId).reverse().toString('hex').toUpperCase(), trustedComment: s.trustedComment };
}

module.exports = { verify };
