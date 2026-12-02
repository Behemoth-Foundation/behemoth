/** 03 — Sites: add your website (the five-step wizard), then its page. */
const { signIn } = require('../demo');

module.exports = {
  id: '03-sites',
  async before(t) {
    await signIn(t);
  },
  async run(t) {
    await t.title('Behemoth tutorial', 'Sites', 'Tell Behemoth where your website lives — then every other app works on it.');
    await t.say('Open <b>Sites</b>. A site is a website or app on your server: its folder, how it runs, its settings and logs.');
    await t.openApp('sites');
    await t.click('Add site', { pause: 1200 });

    await t.say('<b>Step 1 — Basics.</b> A name, its domain, and the folder it lives in.');
    await t.type('css:input[placeholder="e.g. Company website"]', 'Bean & Leaf shop');
    await t.type('css:input[placeholder="What it is, who it\'s for"]', 'Our online coffee shop', { delay: 30 });
    await t.type('css:input[placeholder="shop.example.com"]', 'shop.bean-and-leaf.test', { delay: 30 });
    await t.type('css:input[placeholder="/var/www/shop"]', '/var/www/shop');
    await t.click('css:button[type=submit]', { pause: 1600 });

    await t.say('<b>Step 2 — Running.</b> An address that answers when the site works, and what runs it — here a <b>systemd</b> service called “shop”.');
    await t.type('css:input[placeholder="https://shop.example.com/health"]', 'http://127.0.0.1:3000/health', { delay: 30 });
    await t.select('select', 'systemd unit');
    await t.type('css:input[placeholder="shop (for shop.service)"]', 'shop');
    await t.click('css:button[type=submit]', { pause: 1400 });

    await t.say('<b>Step 3 — Serve it.</b> Behemoth can set up the web server for you. The shop is a Node.js app on port 3000.');
    await t.select('select', 'An app on a port');
    await t.type('css:input[placeholder="3000"]', '3000');
    await t.say('On a real server pick <b>Let’s Encrypt</b> for a free HTTPS certificate. This demo has no public domain, so: HTTP only.');
    await t.select('select', 'HTTP only');
    await t.click('css:button[type=submit]', { pause: 1400 });

    await t.say('<b>Step 4 — Files.</b> Its settings file (.env), and its log — so the Environment Manager and Logs apps can use them.');
    await t.type('css:input[placeholder="/var/www/shop/.env"]', '/var/www/shop/.env', { delay: 25 });
    await t.type('css:input[placeholder="/var/www/shop/.env.example"]', '/var/www/shop/.env.example', { delay: 25 });
    await t.click('Add a log', { pause: 800 });
    await t.type('css:input[aria-label="Log 1 path"]', '/var/log/shop/app.log', { delay: 30 });
    await t.select('select[aria-label="Log 1 format"]', 'plain text');
    await t.click('css:button[type=submit]', { pause: 600 });
    await t.say('<b>Step 5 — Database</b> is optional. <b>Check everything</b> tests it all before saving.');
    await t.click('Check everything', { pause: 1500 });
    await t.say('All green: the folder, the domain, the service, the health check, the settings file and the log.', 500);
    await t.click('css:button[type=submit]', { pause: 2500 });
    await t.say('The shop is added. Its card shows whether it’s up, and opens everything about it.', 1500);
  },
};
