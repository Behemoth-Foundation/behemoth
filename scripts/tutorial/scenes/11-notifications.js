/** 11 — Notifications: where alerts go, and which ones. */
const { signIn, answerCodes } = require('../demo');

module.exports = {
  id: '11-notifications',
  async before(t) {
    await signIn(t);
  },
  async run(t) {
    await t.title('Behemoth tutorial', 'Notifications', 'Get told when something needs you — by email, on your phone, or in your team chat.');
    await t.say('Open <b>Settings → Notifications</b>. First a <b>channel</b>: where messages go.');
    await t.openApp('settings');
    await t.click('Notifications', { pause: 1200 });
    await t.click('Add channel', { pause: 1200 });
    await t.say('Email, Slack, Teams, Discord, Telegram, a phone push (ntfy, Pushover), SMS — or a signed webhook to your own tools.');
    await t.select('select', 'Webhook (signed)');
    await t.type('css:input[placeholder="e.g. Ops Webhook (signed)"]', 'Shop alerts', { delay: 50 });
    await t.type('css:input[placeholder="https://example.com/hooks/behemoth"]', 'http://127.0.0.1:3000/hooks/behemoth', { delay: 30 });
    await t.click('css:button[type=submit]', { pause: 1800 });
    await answerCodes(t);
    await t.say('A webhook gets a <b>signing secret</b> (shown once) so your tool can check messages really come from Behemoth.');
    await t.click('Done', { pause: 1200 });
    await t.say('Then a <b>rule</b>: which events go to which channel — e.g. a site going down, a security alert, a failed backup.');
    await t.click('Add rule', { pause: 1500 });
    await t.click('Certificate / domain expiring', { pause: 500 });
    await t.click('Backup failed', { pause: 500 });
    await t.click('Sign-in from a new address', { pause: 500 });
    await t.say('Choose how serious, and <b>when</b>: right away, or bundled into a daily or weekly digest. Then the channel.');
    await t.select('form select', 'Right away');
    await t.click('Shop alerts (Webhook (signed))', { pause: 800 });
    await t.click('css:button[type=submit]', { pause: 1500 });
    await answerCodes(t);
    await t.hold(1500);
    await t.say('<b>Quiet hours</b> hold non-urgent messages overnight; <b>digests</b> bundle them into one a day.', 1500);
  },
};
