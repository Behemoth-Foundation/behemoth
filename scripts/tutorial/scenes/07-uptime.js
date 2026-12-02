/** 07 — Uptime: watch your site, and a public status page. */
const { signIn } = require('../demo');

module.exports = {
  id: '07-uptime',
  async before(t) {
    await signIn(t);
  },
  async run(t) {
    await t.title('Behemoth tutorial', 'Uptime & status pages', 'Know the moment your site stops answering — and show your visitors how things are.');
    await t.say('Open <b>Uptime</b>. Your site already has a health check from the Sites wizard. Add a <b>monitor</b> for anything else you want watched.');
    await t.openApp('uptime');
    await t.hold(1500);
    await t.click('Add monitor', { pause: 1200 });
    await t.type('css:input[placeholder="e.g. Company website"]', 'Shop home page');
    await t.type('css:input[placeholder="https://example.com"]', 'http://127.0.0.1:3000/', { delay: 40, clear: true });
    await t.select('form select', 'Bean & Leaf shop');
    await t.say('<b>Must contain</b> makes sure the page really works — not just that something answers.');
    await t.type('css:input[placeholder="e.g. Welcome"]', 'Fresh coffee', { delay: 60 });
    await t.click('css:button[type=submit]', { pause: 3000 });
    await t.say('Each monitor shows if it’s up, how fast it answers, and — for real domains — when its certificate and domain expire.', 1500);
    await t.say('When one goes down, Behemoth alerts you (see the Notifications video).');

    await t.say('A <b>status page</b> is a public page your visitors can check. Pick the monitors to show.');
    await t.click('Status pages', { pause: 1200 });
    await t.click('New status page', { pause: 1500 });
    await t.type('css:input[placeholder="Acme status"]', 'Bean & Leaf status');
    await t.type('css:input[placeholder="status"]', 'shop-status');
    await t.type('css:input[placeholder="Live status of our services."]', 'How our shop is doing, right now.', { delay: 35 });
    await t.click('Bean & Leaf shop — health', { pause: 600 }).catch(() => {});
    await t.say('Each one gets a <b>public name</b> — visitors never see your addresses or server names.');
    await t.type('css:input[placeholder="Public name, e.g. Website"]', 'Online shop', { delay: 60 });
    await t.click('Make it', { pause: 2500 });
    await t.say('It can be served on your own domain — or through a Cloudflare tunnel, with no port open.', 1500);
  },
};
