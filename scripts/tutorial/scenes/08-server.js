/** 08 — Your server: Overview, Processes, Services, Jobs. */
const { signIn, answerCodes } = require('../demo');

module.exports = {
  id: '08-server',
  async before(t) {
    await signIn(t);
  },
  async run(t) {
    await t.title('Behemoth tutorial', 'Your server', 'See how your server is doing, and look after what runs on it.');
    await t.say('<b>Overview</b>: live CPU, memory, disk and network — with history, to spot when something changed.');
    await t.openApp('overview');
    await t.hold(4500);
    await t.closeAll();
    await t.say('<b>Processes</b>: every program running on the server, heaviest first. You can stop one (it asks for a 2FA code).');
    await t.hold(800);
    await t.openApp('processes');
    await t.hold(4000);
    await t.closeAll();
    await t.say('<b>Services</b>: the programs that run all the time, like the web server. Start, stop, restart or <b>reload</b> them with a click.');
    await t.hold(800);
    await t.openApp('services');
    await t.hold(2000);
    await t.say('<b>Reload</b> applies new settings without dropping anyone’s connection.');
    await t.click('Reload', { pause: 1200 });
    await t.click('css:[role=dialog] button[type=submit], [role=dialog] button[class*=primary]', { pause: 1500, timeout: 2500 }).catch(() => {});
    await answerCodes(t, { wait: 2500 });
    await t.hold(2500);
    await t.closeAll();
    await t.say('<b>Jobs</b>: the tasks your server runs on a schedule (cron jobs, timers). See when each runs — or run one now.');
    await t.hold(800);
    await t.openApp('jobs');
    await t.hold(4500);
    await t.closeAll();
  },
};
