/** 10 — Users: add a colleague, with a role. */
const { signIn, answerCodes } = require('../demo');

module.exports = {
  id: '10-users',
  async before(t) {
    await signIn(t);
  },
  async run(t) {
    await t.title('Behemoth tutorial', 'Users', 'Give your team their own sign-in — each with 2FA, and only the rights they need.');
    await t.say('Open <b>Users</b> and <b>Add user</b>.');
    await t.openApp('users');
    await t.click('Add user', { pause: 1200 });
    await t.type('css:input[aria-label="Username"]', 'sam');
    await t.type('css:input[aria-label="Full name"]', 'Sam Lee');
    await t.type('css:input[aria-label="Email"]', 'sam@example.com', { delay: 40 });
    await t.say('Pick a <b>role</b>: <b>Admin</b> (everything), <b>Operator</b> (everything but managing users) or <b>Viewer</b> (looks, changes nothing).');
    await t.select('select', 'Operator');
    await t.click('css:button[type=submit]', { pause: 1500 });
    await answerCodes(t);
    await t.hold(2000);
    await t.say('Behemoth gives you a <b>one-time password</b> to pass on. At first sign-in, Sam picks a new one and sets up 2FA.', 1500);
    await t.key('Escape');
    await t.say('From here you can also reset a password or 2FA, see sign-ins, or disable an account.', 500);
  },
};
