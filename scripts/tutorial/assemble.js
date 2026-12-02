#!/usr/bin/env node
/**
 * =============================================================================
 * scripts/tutorial/assemble.js — Recorded scenes → the tutorial videos
 * =============================================================================
 *   node scripts/tutorial/assemble.js
 * From tutorial-out/<scene>.mp4 + .srt (scripts/tutorial/run.js) it makes, in
 * tutorial-out/videos/:
 *   NN - <Chapter>.mp4 + .srt     one short video per chapter (a chapter can
 *                                 be several scenes, joined)
 *   Behemoth tutorial (full).mp4  all chapters in order, with chapter markers
 *   + .srt                        (players show a chapter list)
 *   CONTENTS.md                   the chapters, their length, what they show
 * The captions are drawn INTO the video (no voice); the .srt files carry the
 * same text for players and YouTube.
 * =============================================================================
 */
const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const OUT = path.resolve(__dirname, '..', '..', 'tutorial-out');
const VID = path.join(OUT, 'videos');

// The chapters, in viewing order: [title, what it shows, scene ids].
const CHAPTERS = [
  ['Welcome', 'What Behemoth is, in a minute.', ['00-welcome']],
  ['Installing Behemoth', 'Connect over SSH, run install.sh, the browser setup page (database, admin + 2FA, address), the server-actions code, the first sign-in.', ['01a-start-install', '01b-setup-page', '01c-finish-install']],
  ['The desktop', 'Apps and windows, search (⌘K), light / dark, wallpaper, your account.', ['02-desktop']],
  ['Sites', 'Add your website: the five-step wizard and its checks.', ['03-sites']],
  ['Environment Manager', 'Change a site setting safely: sections, checks, review, backup, history.', ['04-env']],
  ['Logs', "A site's log, live and searchable; the server's own logs.", ['05-logs']],
  ['Database', 'Look into a database, read-only.', ['05b-database']],
  ['Deploy', 'A deploy script: add it, approve it once, run it, history.', ['06-deploy']],
  ['Uptime & status pages', 'A monitor that checks a page really works; a public status page.', ['07-uptime']],
  ['Your server', 'Overview, Processes, Services, Jobs.', ['08-server']],
  ['Files', 'Browse and open files, with safety rules.', ['09-files']],
  ['Users', 'Add a colleague with a role; the one-time password.', ['10-users']],
  ['Notifications', 'A channel (webhook), a rule, quiet hours and digests.', ['11-notifications']],
  ['Security', 'The dashboard, alerts, the firewall, posture.', ['12-security']],
  ['Vault', 'Set up the encrypted password vault.', ['13-vault']],
  ['Backups', 'Destinations, jobs, restore.', ['14-backups']],
  ['Updates', 'Install the security updates, from one place.', ['15-updates']],
  ['Changes', 'Who changed what — searchable.', ['16-changes']],
  ['More servers', 'Add another server with the Behemoth agent.', ['17-agents']],
  ['App Store', 'Switch apps on and off; custom apps.', ['18-appstore']],
  ['Vessels (containers)', 'Containers, their logs, a new container, images and volumes.', ['19-vessels']],
  ['AI', 'An AI engine (64K context), a chat, AI agents: Hermes and its dashboard.', ['20-ai']],
];

const ff = (args) => {
  const r = spawnSync('ffmpeg', ['-y', '-hide_banner', '-loglevel', 'error', ...args], { encoding: 'utf8' });
  if (r.status !== 0) throw new Error(`ffmpeg: ${r.stderr}`);
};
const duration = (f) => Number(spawnSync('ffprobe', ['-v', 'error', '-show_entries', 'format=duration', '-of', 'csv=p=0', f], { encoding: 'utf8' }).stdout.trim());
const tc = (s) => {
  const ms = Math.round(s * 1000);
  const p = (n, w = 2) => String(n).padStart(w, '0');
  return `${p(Math.floor(ms / 3600000))}:${p(Math.floor(ms / 60000) % 60)}:${p(Math.floor(ms / 1000) % 60)},${p(ms % 1000, 3)}`;
};
const mmss = (s) => `${Math.floor(s / 60)}:${String(Math.round(s % 60)).padStart(2, '0')}`;
const parseSrt = (txt) =>
  txt
    .split(/\r?\n\r?\n/)
    .map((b) => b.trim().split(/\r?\n/))
    .filter((l) => l.length >= 3)
    .map((l) => {
      const [a, b] = l[1].split(' --> ').map((x) => {
        const [h, m, rest] = x.split(':');
        const [sec, ms] = rest.split(',');
        return +h * 3600 + +m * 60 + +sec + +ms / 1000;
      });
      return { start: a, end: b, text: l.slice(2).join('\n') };
    });

/** Join mp4s (same codec settings — recorder.js makes them so) + their captions with offsets. */
function join(files, outBase) {
  const list = path.join(VID, `.list-${process.pid}.txt`);
  fs.writeFileSync(list, files.map((f) => `file '${f.replace(/'/g, "'\\''")}'`).join('\n'));
  ff(['-f', 'concat', '-safe', '0', '-i', list, '-c', 'copy', '-movflags', '+faststart', `${outBase}.mp4`]);
  fs.rmSync(list);
  const cues = [];
  let offset = 0;
  for (const f of files) {
    const srt = f.replace(/\.mp4$/, '.srt');
    if (fs.existsSync(srt)) for (const c of parseSrt(fs.readFileSync(srt, 'utf8'))) cues.push({ start: c.start + offset, end: c.end + offset, text: c.text });
    offset += duration(f);
  }
  fs.writeFileSync(`${outBase}.srt`, cues.map((c, i) => `${i + 1}\n${tc(c.start)} --> ${tc(c.end)}\n${c.text}\n`).join('\n'));
  return offset;
}

fs.mkdirSync(VID, { recursive: true });
const made = [];
const missing = [];
let n = 0;
for (const [title, about, scenes] of CHAPTERS) {
  const files = scenes.map((s) => path.join(OUT, `${s}.mp4`));
  const absent = files.filter((f) => !fs.existsSync(f));
  if (absent.length) {
    missing.push(`${title} (${absent.map((f) => path.basename(f)).join(', ')})`);
    continue;
  }
  n += 1;
  const base = path.join(VID, `${String(n).padStart(2, '0')} - ${title.replace(/[/\\:]/g, '-')}`);
  const secs = join(files, base);
  made.push({ n, title, about, base, secs });
  console.log(`✔ ${path.basename(base)}.mp4  ${mmss(secs)}`);
}

// The full video: every chapter, with chapter markers.
const fullBase = path.join(VID, 'Behemoth tutorial (full)');
const total = join(made.map((c) => `${c.base}.mp4`), `${fullBase}.tmp`);
let meta = ';FFMETADATA1\ntitle=Behemoth — the tutorial\n';
let at = 0;
for (const c of made) {
  meta += `\n[CHAPTER]\nTIMEBASE=1/1000\nSTART=${Math.round(at * 1000)}\nEND=${Math.round((at + c.secs) * 1000)}\ntitle=${c.n}. ${c.title}\n`;
  at += c.secs;
}
const metaFile = path.join(VID, '.chapters.txt');
fs.writeFileSync(metaFile, meta);
ff(['-i', `${fullBase}.tmp.mp4`, '-i', metaFile, '-map_metadata', '1', '-map_chapters', '1', '-c', 'copy', '-movflags', '+faststart', `${fullBase}.mp4`]);
fs.renameSync(`${fullBase}.tmp.srt`, `${fullBase}.srt`);
fs.rmSync(`${fullBase}.tmp.mp4`);
fs.rmSync(metaFile);
console.log(`✔ Behemoth tutorial (full).mp4  ${mmss(total)} — ${made.length} chapters`);

// CONTENTS.md
let md = `# Behemoth — the tutorial videos\n\nShort videos, one per part of Behemoth, for people who aren't technical. They have no voice: the captions (in the picture, and in the .srt files) say what's happening and why. The full video has every chapter, with chapter markers.\n\nRecorded ${new Date().toISOString().slice(0, 10)} from a real Behemoth: installed by install.sh on an Ubuntu 24.04 server (a local demo server), and — for Vessels and AI — on a machine with Docker. Nothing is mocked: every click is real.\n\n| # | Video | Length | What it shows |\n| --- | --- | --- | --- |\n`;
at = 0;
for (const c of made) {
  md += `| ${c.n} | ${c.title} | ${mmss(c.secs)} (at ${mmss(at)} in the full video) | ${c.about} |\n`;
  at += c.secs;
}
md += `\n**Full video:** ${mmss(total)}.\n`;
if (missing.length) md += `\n**Not recorded yet:** ${missing.join('; ')}.\n`;
fs.writeFileSync(path.join(VID, 'CONTENTS.md'), md);
if (missing.length) console.log(`(not recorded yet: ${missing.join('; ')})`);
