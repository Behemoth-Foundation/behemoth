/** 01c — Installing, part 3: install.sh finishes (the server-actions QR code), then the first sign-in. */
const { TERMINAL, DEMO, installReplay, printLines, P_SERVER, creds, saveCreds } = require('../demo');

module.exports = {
  id: '01c-finish-install',
  async before(t) {
    await t.nav(TERMINAL, 1500);
    await t.eval('__tut.cursor(false)'); // no mouse in a terminal
  },
  async run(t) {
    const lines = installReplay();
    const from = lines.findIndex((l) => /Answers received/.test(l.plain));
    const qrEnd = lines.findIndex((l, i) => i > from && /Enter this key by hand/.test(l.plain));
    const key = lines[qrEnd].plain.match(/by hand:\s*([A-Z2-7]{16,})/);
    if (key) saveCreds({ opsTotp: key[1] });
    await t.title('Installing Behemoth · 3 of 3', 'Finishing, and signing in', 'install.sh does the rest — then you sign in for the first time.');
    await t.eval(`term.title('root@demo-server — ssh'); term.prompt(${JSON.stringify(P_SERVER('/opt/behemoth-src'))}); term.out(['    …'], 0)`);
    await t.say('Back in the terminal: after you pressed <b>Finish</b>, install.sh sets up the database and deploys Behemoth.');
    await printLines(t, lines.slice(from, qrEnd + 1), 160);
    await t.say('<b>Important:</b> scan this second QR code with your authenticator too. It’s <b>“Behemoth server actions”</b> — deploys, updates, reboots and the Vault ask for its code.', 2500);
    await t.say('It is shown <b>only once</b>. (This demo server is thrown away after the video.)');
    await printLines(t, lines.slice(qrEnd + 1), 120);
    await t.say('<b>Behemoth is installed.</b> Open its address in your browser.', 1000);

    const c = creds();
    await t.nav(`${DEMO}/`, 3500);
    await t.eval('__tut.cursor(true)');
    await t.say('Sign in with the admin account you made on the setup page.');
    await t.type('css:form input:not([type=password])', c.username);
    await t.typeFast('css:input[type=password]', c.password);
    await t.click('Continue', { pause: 2000 });
    await t.say('Then the 6-digit code from your authenticator app.');
    await t.type('css:input[autocomplete="one-time-code"], input[inputmode="numeric"]', await t.code(c.totp), { delay: 140 });
    await t.key('Enter');
    await t.hold(3500);
    await t.say('This is <b>Behemoth</b>. Every tool is an <b>app</b> on this desktop — click an icon to open it.', 1500);
  },
};
