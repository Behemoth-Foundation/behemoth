/** 01a — Installing, part 1: connect over SSH, download Behemoth, start install.sh --gui (its real output, replayed). */
const { TERMINAL, installReplay, printLines, repoUrl, P_LAPTOP, P_SERVER } = require('../demo');

module.exports = {
  id: '01a-start-install',
  async before(t) {
    await t.nav(TERMINAL, 1500);
    await t.eval('__tut.cursor(false)'); // no mouse in a terminal
  },
  async run(t) {
    const lines = installReplay();
    const upTo = lines.findIndex((l) => /Waiting for the setup page/.test(l.plain));
    await t.title('Installing Behemoth · 1 of 3', 'On your server', 'Connect to your server and start the installer. You need an Ubuntu server and about ten minutes.');
    await t.eval("term.title('Terminal — your computer')");
    await t.eval(`term.prompt(${JSON.stringify(P_LAPTOP)})`);
    await t.say('Open a <b>terminal</b> on your computer and connect to your server with <b>SSH</b> — use your server’s IP address or domain.');
    await t.eval("term.type('ssh root@203.0.113.10', 70)");
    await t.eval("term.out(['Welcome to Ubuntu 24.04.5 LTS (GNU/Linux 6.8.0-49-generic aarch64)', ''], 120)");
    await t.eval(`term.title('root@demo-server — ssh'); term.prompt(${JSON.stringify(P_SERVER())})`);
    await t.say('Download Behemoth with <b>git</b>, into the folder <b>/opt/behemoth-src</b>.');
    await t.eval(`term.type(${JSON.stringify(`git clone ${repoUrl()} /opt/behemoth-src`)}, 45)`);
    await t.eval("term.out([\"Cloning into '/opt/behemoth-src'...\", 'Receiving objects: 100% (4,812/4,812), done.'], 400)");
    await t.eval(`term.prompt(${JSON.stringify(P_SERVER())})`);
    await t.eval("term.type('cd /opt/behemoth-src', 70)");
    await t.eval(`term.prompt(${JSON.stringify(P_SERVER('/opt/behemoth-src'))})`);
    await t.say('Start the installer. <b>--gui</b> means it asks its questions in your <b>browser</b> instead of here.');
    await t.eval("term.type('sudo ./install.sh --gui', 80)");
    await printLines(t, lines.slice(0, upTo + 1), 140);
    await t.say('It checks your server and installs what’s missing — Node.js, MongoDB, nginx, the firewall. (This demo server already had them; a fresh one lists them first.)');
    await t.say('Then it prints an <b>address</b> and a one-time <b>setup token</b>. Open the address in your browser…', 1500);
  },
};
