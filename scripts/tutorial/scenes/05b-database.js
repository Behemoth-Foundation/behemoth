/** 05b — Database: look into a database (read-only). */
const { signIn } = require('../demo');

module.exports = {
  id: '05b-database',
  async before(t) {
    await signIn(t);
  },
  async run(t) {
    await t.title('Behemoth tutorial', 'Database', 'Look into your site’s database — safely: it can only read.');
    await t.say('Open <b>Database</b>. It shows Behemoth’s own database — and each site’s, once you add its address in the Sites wizard (step 5).');
    await t.openApp('database');
    await t.hold(2000);
    await t.say('Every <b>collection</b> (a table of records), with how many records it holds and its size.');
    await t.click('sites', { pause: 3000 });
    await t.say('Click one to read its records. Nothing here can change or delete them — it’s <b>read-only</b>.');
    await t.click('Indexes', { pause: 2500 }).catch(() => {});
    await t.say('Sensitive collections (like sign-in sessions) are locked. <b>Slow queries</b> shows what makes a site slow.', 1000);
  },
};
