/** 00 — Welcome: what Behemoth is, in a minute. */
const { signIn } = require('../demo');

module.exports = {
  id: '00-welcome',
  async before(t) {
    await signIn(t);
  },
  async run(t) {
    await t.title('Welcome to', 'Behemoth', 'A control panel for your server that works like the desktop you already know.', 5000);
    await t.say('Behemoth looks after your <b>server</b> and the <b>websites</b> on it — without typing commands.');
    await t.point('css:[data-app-icon="sites"]', '<b>Sites</b>: your websites — their settings, logs, deploys and databases.', 0);
    await t.point('css:[data-app-icon="overview"]', '<b>Your server</b>: how it’s doing, what runs on it, its files and scheduled jobs.', 0);
    await t.point('css:[data-app-icon="security"]', '<b>Security</b>: Behemoth watches for trouble, blocks attackers, and keeps a password vault.', 0);
    await t.point('css:[data-app-icon="backups"]', '<b>Backups</b> and <b>Updates</b>: kept safe and up to date, on a schedule.', 0);
    await t.point('css:[data-app-icon="agents"]', '<b>More servers</b>, <b>containers</b> and <b>AI</b> — when you need them.', 0);
    await t.say('Every risky action asks for a <b>2FA code</b>, and everything is recorded. Each video that follows shows one part — start with <b>Installing</b>.', 1000);
  },
};
