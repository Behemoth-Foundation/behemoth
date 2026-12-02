/** 17 — Agents: your other servers. */
const { signIn, answerCodes } = require('../demo');

module.exports = {
  id: '17-agents',
  async before(t) {
    await signIn(t);
  },
  async run(t) {
    await t.title('Behemoth tutorial', 'More servers', 'One Behemoth can look after sites on all your servers — through the Behemoth agent.');
    await t.say('Open <b>Agents</b> and <b>Add a server</b>. Give it a name.');
    await t.openApp('agents');
    await t.click('Add a server', { pause: 1200 });
    await t.type('css:input[placeholder="e.g. Web 1"]', 'Web 2');
    await t.click('Make the install command', { pause: 1500 });
    await answerCodes(t, { wait: 3000 });
    await t.hold(1500);
    await t.say('Behemoth makes a <b>one-line install command</b>. Copy it, connect to the other server with SSH, and paste it there.', 1500);
    await t.say('The agent connects back to Behemoth. Then that server’s sites, logs, backups and containers work just like this server’s.', 1000);
    await t.click('Done', { pause: 1200 });
  },
};
