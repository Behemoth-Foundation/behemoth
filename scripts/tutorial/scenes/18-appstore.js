/** 18 — App Store: switch apps on and off. */
const { signIn, answerCodes } = require('../demo');

module.exports = {
  id: '18-appstore',
  async before(t) {
    await signIn(t);
  },
  async run(t) {
    await t.title('Behemoth tutorial', 'App Store', 'Only show what you use — and add your own apps.');
    await t.say('Open the <b>App Store</b>. Every app can be switched off — it disappears for everyone, and its part of Behemoth closes.');
    await t.openApp('appstore');
    await t.hold(2000);
    await t.say('Some apps start switched off — like <b>AI</b>. Switch it on…');
    await t.click('AI: off', { pause: 1500 });
    await answerCodes(t);
    await t.hold(1500);
    await t.say('…and its icon appears on the desktop. Nothing is ever deleted by switching an app off.', 1000);
    await t.say('<b>Install from file</b> adds a custom app (a .bhm file). Custom apps run in a sandbox, with only the permissions you approve.', 1000);
  },
};
