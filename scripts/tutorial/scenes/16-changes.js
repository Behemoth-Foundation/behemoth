/** 16 — Changes: who changed what. */
const { signIn } = require('../demo');

module.exports = {
  id: '16-changes',
  async before(t) {
    await signIn(t);
  },
  async run(t) {
    await t.title('Behemoth tutorial', 'Changes', 'Who changed what, and when — for every site and Behemoth itself.');
    await t.say('Open <b>Changes</b>. Every change made in Behemoth is here: settings, deploys, users, monitors — and what was refused.');
    await t.openApp('changes');
    await t.hold(3500);
    await t.say('Filter by site, by kind, or search — “who restarted that?” takes seconds.');
    await t.type('css:input[type=search]', 'deploy', { delay: 100 });
    await t.hold(3000);
    await t.say('<b>Maintenance windows</b> (planned work, with a notice to your visitors) appear here once a site has a maintenance webhook — see the docs.', 1000);
  },
};
