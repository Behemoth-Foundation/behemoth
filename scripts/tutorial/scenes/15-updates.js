/** 15 — Updates: everything that needs updating, in one place. */
const { signIn, answerCodes } = require('../demo');

module.exports = {
  id: '15-updates',
  async before(t) {
    await signIn(t);
  },
  async run(t) {
    await t.title('Behemoth tutorial', 'Updates', 'Ubuntu, Node.js, your sites’ packages, Docker images and Behemoth itself — kept up to date from one place.');
    await t.say('Open <b>Updates</b>. Behemoth checks for you: <b>this server</b> (Ubuntu), each <b>site’s packages</b>, and <b>Behemoth</b> itself.');
    await t.openApp('updates');
    await t.hold(2500);
    await t.say('Pick what to install — <b>security updates</b> are the important ones — then <b>Update now</b>.');
    await t.select('select', 'Security updates');
    await t.click('Update now', { pause: 1500 });
    await answerCodes(t, { wait: 4000 });
    await t.fastForward('⏩ The updates install…', async () => /up to date|No updates|finished|done|nothing to update/i.test(await t.eval('document.body.innerText').catch(() => '')), { timeout: 15 * 60_000, every: 4000 }).catch(() => {});
    await t.hold(2500);
    await t.say('<b>Reboot afterwards</b> (if an update needs it) can wait for a quiet time — Behemoth schedules it.', 1000);
  },
};
