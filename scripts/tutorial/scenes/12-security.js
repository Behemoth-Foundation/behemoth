/** 12 — Security: the SOC, at a glance. */
const { signIn } = require('../demo');

module.exports = {
  id: '12-security',
  async before(t) {
    await signIn(t);
  },
  async run(t) {
    await t.title('Behemoth tutorial', 'Security', 'Behemoth watches your server for you — and tells you what needs a look.');
    await t.say('Open <b>Security</b>. The <b>Dashboard</b> shows what needs a look: open alerts, incidents, blocked addresses.');
    await t.openApp('security');
    await t.hold(3500);
    await t.say('<b>Alerts</b> are things the rules noticed — a sign-in from a new place, an important file changed, software with known problems…');
    await t.click('Alerts', { pause: 3500 });
    await t.say('Click one to see why it fired, then <b>acknowledge</b> or <b>close</b> it. Related alerts are grouped into <b>Incidents</b>.', 1000);
    await t.say('<b>Posture</b> is your server’s health check: the firewall, updates, sign-ins, blocked addresses.');
    await t.click('Posture', { pause: 2500 });
    await t.click('Firewall', { pause: 3500 });
    await t.say('The firewall only lets in what Behemoth needs. Attackers that keep trying are <b>blocked</b> automatically.', 1000);
    await t.click('Summary', { pause: 1500 });
    await t.say('This demo server’s packages are out of date — the <b>Updates</b> app (next video) fixes that.', 1000);
  },
};
