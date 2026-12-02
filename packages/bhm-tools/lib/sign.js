/**
 * =============================================================================
 * lib/sign.js — Your developer key, and minisign-format signatures
 * =============================================================================
 * Behemoth checks a package's SIGNATURE with its PUBLICKEY (minisign's
 * formats, Ed25519 over BLAKE2b-512 — server/src/bhm/package.js). A signed
 * package shows its key id at install, and every UPDATE must come with the
 * same key — so keep the key safe and keep using it.
 *
 *   keygen(file)            a new key → file (JSON, mode 600): { keyId,
 *                           secretKey (PKCS#8, base64), publicKey (minisign
 *                           public-key text) }. Refuses to overwrite.
 *   load(file)              → { keyId, publicKey, sign(data, comment) }
 * The signature verifies with minisign itself too:
 *   minisign -Vm FILES -p PUBLICKEY  (on the file list a package signs).
 * Default key file: ~/.config/bhm/key.json (BHM_KEY or --key to change).
 * =============================================================================
 */

const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const defaultKeyFile = () => process.env.BHM_KEY || path.join(os.homedir(), '.config', 'bhm', 'key.json');

function keygen(file = defaultKeyFile()) {
  if (fs.existsSync(file)) throw new Error(`${file} already exists — a new key would make your apps' updates impossible. Delete it yourself if you really mean it.`);
  const { publicKey, privateKey } = crypto.generateKeyPairSync('ed25519');
  const raw = Buffer.from(publicKey.export({ format: 'jwk' }).x, 'base64url');
  const id = crypto.randomBytes(8);
  const keyId = Buffer.from(id).reverse().toString('hex').toUpperCase();
  const pub = `untrusted comment: minisign public key ${keyId}\n${Buffer.concat([Buffer.from('Ed'), id, raw]).toString('base64')}\n`;
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  fs.writeFileSync(file, `${JSON.stringify({ keyId, keyIdRaw: id.toString('hex'), secretKey: privateKey.export({ type: 'pkcs8', format: 'der' }).toString('base64'), publicKey: pub }, null, 2)}\n`, { mode: 0o600, flag: 'wx' });
  return { file, keyId, publicKey: pub };
}

function load(file = defaultKeyFile()) {
  const k = JSON.parse(fs.readFileSync(file, 'utf8'));
  const privateKey = crypto.createPrivateKey({ key: Buffer.from(k.secretKey, 'base64'), format: 'der', type: 'pkcs8' });
  const id = Buffer.from(k.keyIdRaw, 'hex');
  return {
    keyId: k.keyId,
    publicKey: k.publicKey,
    /** minisign signature text: algorithm "ED" (prehashed), with a signed trusted comment. */
    sign(data, comment) {
      const c = String(comment || '').replace(/[\r\n]/g, ' ');
      const sig = crypto.sign(null, crypto.createHash('blake2b512').update(data).digest(), privateKey);
      const global = crypto.sign(null, Buffer.concat([sig, Buffer.from(c, 'utf8')]), privateKey);
      return `untrusted comment: signature from bhm pack\n${Buffer.concat([Buffer.from('ED'), id, sig]).toString('base64')}\ntrusted comment: ${c}\n${global.toString('base64')}\n`;
    },
  };
}

module.exports = { keygen, load, defaultKeyFile };
