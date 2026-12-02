/** 09 — Files: the whole disk, with safety rules. */
const { signIn } = require('../demo');

module.exports = {
  id: '09-files',
  async before(t) {
    await signIn(t);
  },
  async run(t) {
    await t.title('Behemoth tutorial', 'Files', 'Browse, open, upload and download files on your server — like a folder on your computer.');
    await t.say('Open <b>Files</b>. Folders on the left, their files on the right.');
    await t.openApp('files');
    await t.hold(1500);
    await t.say('<b>Places</b> take you to the usual folders. <b>Web files</b> is where websites live — here, the shop.');
    await t.click('Web files', { pause: 2000 });
    await t.click('shop', { double: true, pause: 2500 });
    await t.say('Open a file to read or edit it. Upload, download, rename, new folder — all here.');
    await t.click('server.js', { double: true, pause: 3000 }).catch(() => {});
    await t.say('System files have <b>safety rules</b>: some can only be read, and risky changes ask for a code. Deleted files go to a <b>trash</b> for 7 days.', 1000);
  },
};
