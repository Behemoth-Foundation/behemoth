/**
 * 01b — Installing, part 2: the browser setup page (install.sh --gui).
 * Before: install.sh is waiting in the demo server (it printed the address
 * and the one-time token).
 */
const { creds, saveCreds, installLog } = require('../demo');

module.exports = {
  id: '01b-setup-page',
  async before(t) {
    const m = installLog().match(/Setup token:\s+([0-9a-f]{32,})/);
    if (!m) throw new Error('install.sh is not waiting for the setup page');
    this.token = m[1];
    await t.nav('https://127.0.0.1:8443/', 3500);
  },
  async run(t) {
    const c = creds();
    await t.title('Installing Behemoth · 2 of 3', 'The setup page', 'install.sh asks its questions in your browser.');
    await t.say('Open the address <b>install.sh</b> printed. Your browser warns about its certificate once — check the fingerprint it printed matches, then continue.');
    await t.say('Copy the <b>setup token</b> from your SSH terminal and paste it here. It works for 60 minutes.');
    await t.typeFast('css:#su-token', this.token);
    await t.click('Continue', { pause: 1500 });

    await t.say('<b>Database.</b> Most people keep it <b>on this server</b>: install.sh installs MongoDB here, reachable only from this machine.');
    await t.point('On this server', null, 1500);
    await t.click('css:form button[type=submit]', { pause: 1500 });

    await t.say('<b>Your admin account.</b> Pick a username and a strong password — you will sign in with them.');
    await t.type('css:#su-user', c.username);
    await t.type('css:#su-name', c.name, { delay: 35 });
    await t.typeFast('css:#su-pw', c.password);
    await t.typeFast('css:#su-pw2', c.password);
    await t.click('css:form button[type=submit]', { pause: 2000 });

    await t.say('Now <b>two-factor sign-in</b>: open your authenticator app (Google Authenticator, Authy, 1Password…), tap <b>+</b> and scan this code.', 1500);
    const secret = (await t.eval("document.querySelector('code')?.textContent || ''")).replace(/\s+/g, '');
    if (!/^[A-Z2-7]{16,}$/.test(secret)) throw new Error('no 2FA key on the page');
    saveCreds({ totp: secret });
    await t.say('Your app now shows a <b>6-digit code</b> that changes every 30 seconds. Type it here.');
    await t.type('css:#su-code', await t.code(secret), { delay: 140 });
    await t.click('css:form button[type=submit]', { pause: 2000 });

    await t.say('<b>How will you reach Behemoth?</b> With a domain is best — it gets a free certificate. This demo uses the server’s IP address.');
    await t.point('A domain', null, 1800);
    await t.click('IP address only', { pause: 1200 });
    await t.click('css:form button[type=submit]', { pause: 1800 });

    await t.say('Check your answers, then <b>Finish and install</b>. After this, install.sh does the rest.');
    await t.click('Finish and install', { pause: 3000 });
    await t.say('This page now shows each step as install.sh works…', 3000);
    await t.fastForward('⏩ A few minutes later…', async () => /Behemoth is installed|Installed|Done|finished/i.test(await t.eval('document.body.innerText').catch(() => '')) || /First admin[\s\S]*✓/.test(installLog()), { timeout: 25 * 60_000, every: 3000 });
    await t.hold(2500);
    await t.say('Done. The setup page closes itself — Behemoth is installed.', 1000);
  },
};
