/** 14 — Backups: tools, a destination (+ its recovery key), a job, a first backup. */
const { signIn, answerCodes, stepUp, demoExec, creds } = require('../demo');

const text = (t) => t.eval('document.body.innerText').catch(() => '');
const clickFirst = async (t, labels, opts) => {
  for (const l of labels) if (await t.click(l, { ...opts, timeout: 1500 }).then(() => true).catch(() => false)) return l;
  throw new Error(`none of: ${labels.join(', ')}`);
};

module.exports = {
  id: '14-backups',
  async before(t) {
    await signIn(t);
    // A clean start (re-recordable): no jobs, no destinations, no tools, an empty backup disk.
    await stepUp(t);
    const ops = await t.code(creds().opsTotp);
    await t.eval(`(async () => {
      const o = await (await fetch('/api/backups')).json();
      for (const j of o.jobs || []) await fetch('/api/backups/jobs/' + j.id + '?code=${ops}', { method: 'DELETE' });
      for (const d of o.destinations || []) await fetch('/api/backups/destinations/' + d.id, { method: 'DELETE' });
    })()`);
    demoExec('rm -rf /mnt/backup-disk/behemoth/* /usr/local/lib/behemoth/bin/restic /usr/local/lib/behemoth/bin/rclone');
    // …and no Activity left over from earlier recordings (runs outlive their job).
    demoExec('set -a; . /var/lib/behemoth/behemoth.env; mongosh --quiet "$BEHEMOTH_MONGODB_URI" --eval "db.backupRuns.deleteMany({})"');
    await t.nav(`${require('../demo').DEMO}/`, 3000);
    await t.closeAll();
  },
  async run(t) {
    await t.title('Behemoth tutorial', 'Backups', 'Encrypted backups of Behemoth and your sites — on a schedule, with a one-button restore.');
    await t.say('Open <b>Backups</b>. The first time, Behemoth installs its backup tools — checked against their published fingerprints.');
    await t.openApp('backups');
    await t.click('Install them', { pause: 1500 });
    await answerCodes(t, { wait: 4000 });
    await t.fastForward('⏩ The tools download and install…', async () => !/Install them/.test(await text(t)), { timeout: 10 * 60_000, every: 3000 });
    await t.hold(1500);

    await t.say('First a <b>destination</b>: where backups go. S3, Backblaze, SFTP, a NAS, Google Drive… — here, a second disk.');
    await t.click('Destinations', { pause: 1200 });
    await t.click('Add destination', { pause: 1500 });
    await t.select('select', 'A folder on this server');
    await t.type('css:input[placeholder="e.g. Backblaze — offsite"]', 'Backup disk');
    await t.type('css:input[placeholder="/mnt/backup-disk/behemoth"]', '/mnt/backup-disk/behemoth', { delay: 35 });
    await t.click('Create', { pause: 2000 });
    await answerCodes(t, { wait: 2500 });
    await t.waitText('Recovery key', 60_000);
    await t.say('Everything is <b>encrypted</b> with this <b>recovery key</b>. Store it somewhere safe, away from this server — without it, nobody can read the backups.', 1500);
    await t.click('I stored the recovery key somewhere safe', { pause: 800 });
    await t.click('Done', { pause: 1200 });

    await t.say('Then a <b>job</b>: what to back up, and when.');
    await t.click('Jobs', { pause: 1200 });
    await t.click('New job', { pause: 1500 });
    await t.type('css:input[placeholder="e.g. Nightly — everything"]', 'Nightly — Behemoth + shop', { delay: 40 });
    // Tick each one (only if it isn't ticked already — a click would untick it).
    for (const what of ['Behemoth itself', 'Bean & Leaf shop']) {
      const on = await t.eval(`(() => { const l = [...document.querySelectorAll('label')].find((x) => x.offsetParent && x.textContent.includes(${JSON.stringify(what)})); const c = l && (l.querySelector('input[type=checkbox]') || (l.htmlFor && document.getElementById(l.htmlFor))); return c ? c.checked : null; })()`);
      if (on === false) await t.click(what, { pause: 600 });
      else await t.point(what, null, 600);
    }
    await t.say('Pick your sites (with their databases), Behemoth itself, any folder. Then <b>every day</b> at a quiet hour.');
    await t.select('form select, select', 'Every day');
    await t.eval(`(() => { const e = [...document.querySelectorAll('input[type=time]')].find((x) => x.offsetParent); if (!e) return; Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(e, '03:00'); e.dispatchEvent(new Event('input', { bubbles: true })); e.dispatchEvent(new Event('change', { bubbles: true })); })()`);
    await t.hold(800);
    await t.click('css:button[type=submit]', { pause: 1800 });
    await answerCodes(t, { wait: 3000 });
    await t.hold(1500);
    await t.say('Backups run as the server’s administrator, so a new job is <b>approved</b> once with the server actions code.', 500);
    if (/Approve/.test(await text(t))) {
      await clickFirst(t, ['Approve…', 'Approve'], { pause: 1500 });
      await answerCodes(t, { caption: false, wait: 4000 });
      await t.hold(1500);
    }

    await t.say('No need to wait for tonight: <b>back up now</b>.');
    await clickFirst(t, ['Back up now', 'Run now', 'Run'], { pause: 1500 });
    await answerCodes(t, { caption: false, wait: 3000 });
    await t.fastForward('⏩ The first backup runs…', async () => /(succeeded|success|finished|done|completed)/i.test(await text(t)), { timeout: 15 * 60_000, every: 3000 }).catch(() => {});
    await t.hold(2000);
    await t.say('Each backup only stores what changed. <b>Restore</b> brings back files or a database in one step.', 1500);
    // Right after the first backup Behemoth test-restores it on its own: wait for that verdict.
    await t.click('Close', { pause: 1000 }).catch(() => {});
    await t.fastForward('⏩ Behemoth test-restores the first backup…', async () => /Last proven restore:\s*(passed|FAILED)/.test(await text(t)), { timeout: 10 * 60_000, every: 3000 }).catch(() => {});
    await t.hold(800);
    await t.say('And it <b>test-restores</b> on its own — after the first backup, then every month — to <b>prove</b> the backups work.', 500);
    await t.point('Last proven restore', null, 2500).catch(() => {});
    await t.click('Activity', { pause: 2500 }).catch(() => {});
  },
};
