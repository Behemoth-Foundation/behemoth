/** 13 — Vault: an encrypted password vault. */
const { signIn, creds, saveCreds } = require('../demo');
const crypto = require('node:crypto');

module.exports = {
  id: '13-vault',
  async before(t) {
    await signIn(t);
    if (!creds().vault) saveCreds({ vault: `Vault-${crypto.randomBytes(9).toString('base64url')}` });
  },
  async run(t) {
    const c = creds();
    await t.title('Behemoth tutorial', 'Vault', 'Keep your team’s passwords and keys in one safe place — encrypted end to end.');
    await t.say('Open <b>Vault</b>. The first time, you set a <b>master password</b>. Only someone who knows it can open the vault — not even the server can read it.');
    await t.openApp('vault');
    await t.hold(1500);
    await t.say('Setting it up asks for the <b>server actions</b> code, then the master password twice.');
    await t.type('css:input[aria-label="Server actions code"], input[placeholder="Server actions code"]', await t.code(c.opsTotp), { delay: 120 });
    await t.typeFast('css:input[aria-label="Master password"]', c.vault);
    await t.typeFast('css:input[aria-label="Master password again"]', c.vault);
    await t.click('Create vault', { pause: 3000 });
    await t.say('Your vault is ready. <b>Don’t lose the master password</b> — nobody can recover it.', 500);
    await t.click('Add', { pause: 1500 }).catch(() => t.click('New', { pause: 1500 }));
    await t.hold(2500);
  },
};
