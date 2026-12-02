/** 05 — Logs: a site's log, live, searchable. */
const { signIn, demoExec } = require('../demo');

module.exports = {
  id: '05-logs',
  async before(t) {
    await signIn(t);
    // Some visits to the shop, so its log has something to show.
    demoExec("for p in / /products /cart /checkout / /about /health; do curl -s -o /dev/null -A 'Mozilla/5.0 (demo visitor)' http://127.0.0.1:3000$p; done");
  },
  async run(t) {
    await t.title('Behemoth tutorial', 'Logs', 'What your site and server are doing — live, searchable, without a terminal.');
    await t.say('Open <b>Logs</b> and pick your site. Its log files are the ones you added in the Sites wizard.');
    await t.openApp('logs');
    await t.select('select', 'Bean & Leaf shop');
    await t.hold(1500);
    await t.click('app.log', { pause: 2500 });
    await t.say('Each line is something that happened. <b>Live</b> shows new lines as they arrive.');
    await t.point('css:button[aria-label="Live"], label', null, 1200).catch(() => {});
    await t.say('Search for anything — here, every visit to the <b>checkout</b>.');
    await t.type('css:input[type=search]', 'checkout', { delay: 100 });
    await t.hold(2500);
    await t.type('css:input[type=search]', '', { clear: true });
    await t.say('<b>Every log</b> has the server’s own logs too: Behemoth’s <b>audit log</b> (every sign-in and action), <b>nginx</b> (web visitors), the system journal…');
    await t.select('select', 'Every log');
    await t.hold(1200);
    await t.click('Audit log', { pause: 3000 });
    await t.click('Access', { pause: 3000 });
    await t.say('<b>Errors</b> and <b>Warnings</b> filter to what needs attention. Everything can be downloaded.', 500);
  },
};
