/**
 * =============================================================================
 * utils/secretBox.js — Encrypt Behemoth's own secrets (accounts' 2FA secrets…)
 * =============================================================================
 * AES-256-GCM, stored as  v1:<iv>:<tag>:<ciphertext>  (base64). The key is
 * DERIVED (HKDF) from BEHEMOTH_2FA_KEY with a fixed label, so the raw key
 * is never used directly. (Local development without that key: a fixed dev
 * value — production refuses to start without BEHEMOTH_2FA_KEY.)
 *
 * ⚠ Changing BEHEMOTH_2FA_KEY makes every account's 2FA unreadable — an
 *   admin would then have to reset everyone's 2FA.
 * =============================================================================
 */

const crypto = require('node:crypto');

/**
 * A box for one key: { seal, open }. The AES key is DERIVED (HKDF) from the
 * 64-hex BEHEMOTH_2FA_KEY (or a fixed dev value when there's none).
 * The setup wizard (setup/setupServer.js) uses makeBox() directly — it runs
 * before Behemoth's settings can be loaded, with the key handed to it by
 * install.sh — so it seals the first admin's 2FA secret exactly the way the
 * server will open it.
 */
function makeBox(hexKey) {
  const base = hexKey ? Buffer.from(hexKey, 'hex') : Buffer.from('behemoth-dev-only-key');
  const KEY = Buffer.from(crypto.hkdfSync('sha256', base, 'behemoth', 'console-account-secrets', 32));
  return {
    seal(plain) {
      const iv = crypto.randomBytes(12);
      const c = crypto.createCipheriv('aes-256-gcm', KEY, iv);
      const data = Buffer.concat([c.update(String(plain), 'utf8'), c.final()]);
      return `v1:${iv.toString('base64')}:${c.getAuthTag().toString('base64')}:${data.toString('base64')}`;
    },
    open(sealed) {
      const [v, iv, tag, data] = String(sealed || '').split(':');
      if (v !== 'v1' || !iv || !tag || data === undefined) return null;
      try {
        const d = crypto.createDecipheriv('aes-256-gcm', KEY, Buffer.from(iv, 'base64'));
        d.setAuthTag(Buffer.from(tag, 'base64'));
        return Buffer.concat([d.update(Buffer.from(data, 'base64')), d.final()]).toString('utf8');
      } catch {
        return null;
      }
    },
  };
}

// Behemoth's own box, made on first use (so merely loading this file never
// pulls in config/env.js).
let box = null;
const own = () => box || (box = makeBox(require('../config/env').twoFactor.encryptionKey));

module.exports = { seal: (plain) => own().seal(plain), open: (sealed) => own().open(sealed), makeBox };
