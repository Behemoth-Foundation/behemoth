/** 19 — Vessels: Docker containers, safely. (Recorded on the Mac test stack — Docker Desktop.) */
const { stackSignIn } = require('../demo');

module.exports = {
  id: '19-vessels',
  async before(t) {
    await stackSignIn(t, ['vessels', 'ai']);
  },
  async run(t) {
    await t.title('Behemoth tutorial', 'Vessels (containers)', 'Run and look after Docker containers — without giving anyone the keys to the whole server.');
    await t.say('Switch <b>Vessels</b> on in the App Store (it needs Docker on the server). Then open it: every container, its state and its ports.');
    await t.openApp('vessels');
    await t.hold(2500);
    await t.say('Click a container to see its CPU, memory, settings and <b>live logs</b>.');
    await t.click('bhm-hermes', { pause: 3500 });
    await t.say('Start, stop, restart or remove it with the buttons. Running a command inside asks for the server code.', 500);
    await t.click('Close', { pause: 1000 });
    await t.say('<b>New container</b>: an image, a name, its ports and settings.');
    await t.click('New container', { pause: 1500 });
    await t.say('Anything risky — full access to the server, its network, or a folder of it — is marked, and asks for the <b>server actions</b> code.', 1500);
    await t.click('Cancel', { pause: 1000 });
    await t.say('<b>Stacks</b> runs compose files from your sites’ folders; <b>Images</b>, <b>Volumes</b> and <b>Networks</b> keep things tidy.');
    await t.click('Images', { pause: 2500 });
    await t.click('Volumes', { pause: 2500 });
    await t.say('Behemoth never joins the <b>docker</b> group (which would mean full control of the server): a small helper passes on only the safe parts.', 500);
  },
};
