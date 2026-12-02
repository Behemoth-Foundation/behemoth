/** 06 — Deploy: publish a new version of a site with one button. */
const { signIn, answerCodes } = require('../demo');

module.exports = {
  id: '06-deploy',
  async before(t) {
    await signIn(t);
    // (Re-recording: remove a deploy config left from an earlier take.)
    await t.openApp('deploy', { max: false });
    for (let i = 0; i < 3; i++) {
      const had = await t.click('Remove', { pause: 800, timeout: 1500 }).then(() => true).catch(() => false);
      if (!had) break;
      await t.click('css:[role=dialog] button[class*=danger], [role=dialog] button[type=submit]', { pause: 1200, timeout: 2000 }).catch(() => {});
      await require('../demo').answerCodes(t, { caption: false, wait: 2500 });
    }
    await t.closeAll();
  },
  async run(t) {
    await t.title('Behemoth tutorial', 'Deploy', 'Put a new version of your site live with one button — with a log, a health check and history.');
    await t.say('Open <b>Deploy</b>. Each site can have a <b>deploy script</b>: the steps that put a new version live (get the code, build, restart).');
    await t.openApp('deploy');
    await t.click('Deploy config', { pause: 1400 });
    await t.say('Tell Behemoth which script to run, <b>as which user</b> (the site’s own user is safest), and an address to check afterwards.');
    await t.type('css:input[placeholder="e.g. Production"]', 'Production');
    await t.type('css:input[placeholder="/var/www/shop/deploy.sh"]', '/var/www/shop/deploy.sh', { delay: 30 });
    await t.type('css:input[placeholder="www-data"]', 'shop');
    await t.type('css:input[placeholder="https://shop.example.com/health"]', 'http://127.0.0.1:3000/health', { delay: 30 });
    await t.click('css:[role=dialog] button[type=submit]', { pause: 1500 });
    await answerCodes(t);
    await t.hold(1500);
    await t.say('A new script must be <b>approved</b> once: the server checks who owns it and who can change it. That asks for the <b>server actions</b> code.');
    await t.click('Approve…', { pause: 1500 });
    await answerCodes(t, { caption: false, wait: 4000 });
    await t.hold(1500);
    await t.say('Approved. From now on, <b>Run</b> deploys the site — you watch it, line by line, then Behemoth checks the site still answers.');
    await t.click('Run', { pause: 1500 });
    await answerCodes(t, { caption: false, wait: 3000 });
    await t.hold(6000);
    await t.click('History', { pause: 2500 });
    await t.say('<b>History</b> keeps every deploy: who, when, and how it went. The <b>Behemoth</b> tab updates Behemoth itself the same way.', 500);
  },
};
