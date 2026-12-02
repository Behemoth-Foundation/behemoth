/** 04 — The Environment Manager: change a site's setting safely. */
const { signIn, answerCodes } = require('../demo');

module.exports = {
  id: '04-env',
  async before(t) {
    await signIn(t);
  },
  async run(t) {
    await t.title('Behemoth tutorial', 'Environment Manager', 'Change your site’s settings (its .env file) — with checks, and an undo.');
    await t.say('Open the <b>Environment Manager</b> and pick your site.');
    await t.openApp('env');
    await t.select('select', 'Bean & Leaf shop');
    await t.hold(1200);
    await t.say('Settings come in sections, each with what it means. Change one — here, the shop’s name.');
    await t.type('css:input[aria-label="SHOP_NAME"]', 'Bean & Leaf Coffee Roasters', { clear: true, delay: 50 });
    await t.say('Changed settings are marked, with an <b>Undo</b>. Behemoth checks every value: a port must be a port, an address an address.');
    await t.click('Server', { pause: 1500 });
    await t.point('PORT', 'Settings that can break the site carry a warning — and ask you to confirm.', 500);
    await t.click('Payments', { pause: 1500 });
    await t.say('Secret values (like a payment key) are never shown again once saved.', 500);
    await t.say('When you’re ready, <b>Review</b> the changes…');
    await t.click('Review 1 change', { pause: 1500 });
    await t.say('…then <b>Apply</b>. The file is backed up first.');
    await t.click('Apply changes', { pause: 1500 });
    await answerCodes(t);
    await t.hold(1500);
    await t.say('Saved. <b>History</b> keeps every change — and can put an old value back.');
    await t.click('History', { pause: 2500 });
    await t.say('The site reads its settings when it starts — so restart it afterwards; the message says how.', 500);
    await t.key('Escape');
  },
};
