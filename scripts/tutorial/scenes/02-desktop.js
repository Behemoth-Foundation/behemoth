/** 02 — The desktop: windows, search, the theme and wallpaper. */
const { signIn } = require('../demo');

module.exports = {
  id: '02-desktop',
  async before(t) {
    await signIn(t);
  },
  async run(t) {
    await t.title('Behemoth tutorial', 'The desktop', 'Apps, windows and search — Behemoth works like the computer you already know.');
    await t.say('Every tool is an <b>app</b>. Click an icon once to open it — here, <b>Overview</b>.');
    await t.openApp('overview', { max: false });
    await t.hold(1500);
    await t.say('Apps open in <b>windows</b>. The <b>green</b> button makes a window full size; the <b>red</b> one closes it.');
    await t.point('css:button[aria-label="Maximize"]', null, 1200);
    await t.maximize();
    await t.hold(1500);
    await t.click('css:button[aria-label="Restore size"]', { pause: 1000 });
    await t.say('Open windows sit in the <b>taskbar</b> at the bottom — click one to bring it back.');
    await t.openApp('uptime', { max: false });
    await t.hold(1000);
    await t.click('css:button[aria-label="Close Uptime"]', { pause: 800 });
    await t.click('css:button[aria-label="Close Overview"]', { pause: 800 });

    await t.say('<b>Search</b> finds any app, site or setting. Click the magnifier — or press <b>⌘K</b> (Ctrl K on Windows).');
    await t.click('css:button[aria-label="Search Behemoth"]', { pause: 1000 });
    await t.type('css:input[type=search], input[placeholder*="Search"]', 'backup', { delay: 110 });
    await t.hold(2500);
    await t.key('Escape');

    await t.say('Make it yours in <b>Settings</b>: light or dark, Liquid Glass, and the wallpaper.');
    await t.openApp('settings');
    await t.click('Light', { pause: 1800 });
    await t.click('Dark', { pause: 1400 });
    await t.click('Aurora', { pause: 1800 });
    await t.click('Waves', { pause: 1200 });
    await t.say('<b>My account</b> has your name, password and 2FA. <b>Notifications</b> sends alerts to your email, phone or chat — it has its own video.');
    await t.click('My account', { pause: 2500 });
    await t.click('css:button[aria-label="Close Settings"]', { pause: 800 });
  },
};
