/**
 * =============================================================================
 * scripts/tutorial/demo.js — The demo environment the tutorial scenes use
 * =============================================================================
 *   DEMO       the demo server: a systemd Ubuntu container (demo-server/
 *              Dockerfile, "bhm-demo-server") with Behemoth installed by its
 *              own install.sh, at https://127.0.0.1 (self-signed)
 *   STACK      this machine's AI test stack (http://localhost:5055) — for
 *              Vessels and AI, where Docker Desktop runs the containers
 *   creds()    the demo admin's username / password / 2FA key — made once,
 *              kept in tutorial-out/.demo-credentials.json (git-ignored;
 *              throwaway values for the throwaway server)
 * =============================================================================
 */
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const OUT = path.resolve(__dirname, '..', '..', 'tutorial-out');
const CREDS = path.join(OUT, '.demo-credentials.json');
const DEMO = 'https://127.0.0.1';
const CONTAINER = 'bhm-demo-server';

function creds() {
  if (!fs.existsSync(CREDS)) {
    fs.mkdirSync(OUT, { recursive: true });
    const pw = `Demo-${crypto.randomBytes(9).toString('base64url')}-9`;
    fs.writeFileSync(CREDS, JSON.stringify({ username: 'alex', name: 'Alex Rivera', email: 'alex@example.com', password: pw }, null, 2), { mode: 0o600 });
  }
  return JSON.parse(fs.readFileSync(CREDS, 'utf8'));
}

function saveCreds(more) {
  fs.writeFileSync(CREDS, JSON.stringify({ ...creds(), ...more }, null, 2), { mode: 0o600 });
}

/** A command in the demo server (as root) → stdout. */
function demoExec(cmd, { check = true } = {}) {
  const r = spawnSync('docker', ['exec', CONTAINER, 'bash', '-lc', cmd], { encoding: 'utf8', timeout: 20 * 60_000 });
  if (check && r.status !== 0) throw new Error(`demo: ${cmd.slice(0, 80)} → ${r.stderr.slice(-400)}`);
  return r.stdout;
}

/** install.sh's terminal output so far (colours removed). */
const installLog = () => demoExec("sed 's/\\x1b\\[[0-9;?]*[A-Za-z]//g' /root/install.typescript", { check: false });

module.exports = { OUT, DEMO, CONTAINER, creds, saveCreds, demoExec, installLog };

// ---- install.sh's real output, for the terminal replay ------------------------------------
const ESC_COLORS = { 30: '#6e7681', 31: '#ff7b72', 32: '#7ee787', 33: '#e3b341', 34: '#79c0ff', 35: '#d2a8ff', 36: '#56d4dd', 37: '#d8dee9', 90: '#8b949e', 91: '#ffa198', 92: '#56d364', 93: '#e3b341', 94: '#a5d6ff', 95: '#e2c5ff', 96: '#b3f0ff', 97: '#ffffff' };
const escapeHtml = (s) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

/** One terminal line with ANSI SGR colours → HTML (other control codes dropped). */
function ansiToHtml(raw) {
  let out = '';
  let open = 0;
  let style = { color: null, bold: false, dim: false };
  const parts = raw.split(/(\x1b\[[0-9;?]*[A-Za-z])/);
  for (const p of parts) {
    const m = p.match(/^\x1b\[([0-9;]*)m$/);
    if (m) {
      for (const code of (m[1] || '0').split(';').map(Number)) {
        if (code === 0) style = { color: null, bold: false, dim: false };
        else if (code === 1) style.bold = true;
        else if (code === 2) style.dim = true;
        else if (ESC_COLORS[code]) style.color = ESC_COLORS[code];
      }
      out += '</span>'.repeat(open);
      open = 0;
      const css = [style.color ? `color:${style.color}` : '', style.bold ? 'font-weight:700' : '', style.dim ? 'opacity:.6' : ''].filter(Boolean).join(';');
      if (css) {
        out += `<span style="${css}">`;
        open = 1;
      }
    } else if (!p.startsWith('\x1b')) out += escapeHtml(p);
  }
  return out + '</span>'.repeat(open);
}

/**
 * install.sh's real terminal output as HTML lines, tidied for a video:
 * build tool noise folded away, the checkout shown where the docs put it
 * (/opt/behemoth-src) and the warning only the demo's path caused dropped.
 */
function installReplay() {
  const raw = demoExec('cat /root/install.typescript');
  const lines = raw
    .replace(/\r\n/g, '\n')
    .split('\n')
    .map((l) => l.split('\r').pop()) // a line redrawn with \r: its last state
    .filter((l, i) => i > 0 && !/^Script (started|done)/.test(l));
  const out = [];
  let inBuild = false;
  for (let l of lines) {
    const plain = l.replace(/\x1b\[[0-9;?]*[A-Za-z]/g, '');
    if (/==> (Preparing|Building release)/.test(plain)) inBuild = true;
    else if (/^==> /.test(plain)) inBuild = false;
    if (inBuild && !/==>|✓ Built|✓ built in|Release built|✓ Ready/.test(plain)) continue;
    if (/can't read \/root\/Behemoth|Deploy center can't show its git status|^debconf: /.test(plain)) continue;
    l = l.replace(/\/root\/Behemoth/g, '/opt/behemoth-src');
    out.push({ html: ansiToHtml(l), plain, qr: /[█▄▀]{6,}/.test(plain) });
  }
  // The QR code: the terminal was 100 columns wide when it was recorded, so
  // some rows broke. Draw the SAME code again (deploy.sh's otpauth link, from
  // the key printed under it) with qrcode — the library Behemoth itself uses.
  const keyLine = out.find((l) => /Enter this key by hand:/.test(l.plain));
  const first = out.findIndex((l) => l.qr);
  if (keyLine && first >= 0) {
    const secret = keyLine.plain.match(/by hand:\s*([A-Z2-7]+)/)[1];
    const uri = require('../../ops-helper/totp.js').otpauthUri({ secret, account: 'server', issuer: 'Behemoth server actions' });
    let qr = '';
    require('../../server/node_modules/qrcode').toString(uri, { type: 'utf8', margin: 2 }, (err, s) => (qr = err ? '' : s));
    const rows = qr.split('\n').filter(Boolean).map((r) => ({ html: escapeHtml(r), plain: r, qr: true }));
    const last = out.reduce((n, l, i) => (l.qr ? i : n), first);
    if (rows.length) out.splice(first, last - first + 1, ...rows);
  }
  return out;
}

/** The repository the install chapter clones (TUT_REPO_URL overrides it). */
function repoUrl() {
  // The public repository — what viewers will type (not this checkout's remote).
  return process.env.TUT_REPO_URL || 'https://github.com/Behemoth-Foundation/behemoth.git';
}

module.exports.repoUrl = repoUrl;
module.exports.ansiToHtml = ansiToHtml;

const TERMINAL = `file://${path.join(__dirname, 'terminal.html')}`;

/** Print replay lines in the terminal page (QR rows in a smaller, square font). */
async function printLines(t, lines, ms = 45) {
  for (const l of lines) await t.eval(`term.out([${JSON.stringify(l.html)}], 0, ${JSON.stringify(l.qr ? 'qr' : '')})`).then(() => new Promise((r) => setTimeout(r, l.qr ? 8 : ms)));
}
const P_LAPTOP = '<span class="p">you@laptop</span>:<span class="h">~</span>$ ';
const P_SERVER = (dir = '~') => `<span class="p">root@demo-server</span>:<span class="h">${dir}</span># `;

module.exports.TERMINAL = TERMINAL;
module.exports.printLines = printLines;
module.exports.P_LAPTOP = P_LAPTOP;
module.exports.P_SERVER = P_SERVER;

/** Sign in to the demo server (not recorded): username, password, 2FA code. */
async function signIn(t) {
  const { Recorder } = require('./recorder');
  const c = creds();
  await t.nav(`${DEMO}/`, 3000);
  if (await t.eval("!!document.querySelector('[data-app-icon]')")) return t.closeAll(); // already in: a clean desktop
  await t.type('css:form input:not([type=password])', c.username, { delay: 5 });
  await t.type('css:input[type=password]', c.password, { delay: 5 });
  await t.click('Continue', { pause: 1500 });
  // A code used in this 30 s window (by another run) is refused — Behemoth's
  // replay protection: then once more with the next window's code.
  for (let attempt = 0; attempt < 2; attempt++) {
    await t.type('css:input[autocomplete="one-time-code"], input[inputmode="numeric"]', await t.code(c.totp), { delay: 5, clear: attempt > 0 });
    await t.key('Enter');
    await new Promise((r) => setTimeout(r, 3500));
    if (await t.eval("!!document.querySelector('[data-app-icon]')")) break;
    t.lastStep = { ...(t.lastStep || {}), [c.totp]: Math.floor(Date.now() / 30000) };
  }
  if (!(await t.eval("!!document.querySelector('[data-app-icon]')"))) throw new Error('sign-in failed');
  await t.closeAll();
}
/** The server-actions code (risky actions) — what the authenticator shows for "Behemoth server actions". */
const opsCode = (t) => t.code(creds().opsTotp);

module.exports.signIn = signIn;
module.exports.opsCode = opsCode;

/**
 * Answer the confirmation a risky action asks for, if one is open:
 *   - the 2FA step-up (StepUpDialog) → the sign-in authenticator's code;
 *   - the server code (ServerCodeDialog) → "Behemoth server actions".
 * `caption`: say what's happening (once). → which one was answered, or null.
 */
async function answerCodes(t, { caption = true, wait = 2500 } = {}) {
  const c = creds();
  const end = Date.now() + wait;
  while (Date.now() < end) {
    const kind = await t.eval(`(() => {
      const vis = (e) => e && e.offsetParent !== null;
      if (vis(document.querySelector('input[aria-label="Server code"]'))) return 'server';
      const su = document.querySelector('[aria-labelledby="stepup-title"] input');
      if (vis(su)) return 'stepup';
      return null; })()`);
    if (kind === 'stepup') {
      if (caption) await t.say('Risky changes ask for a <b>fresh 2FA code</b> — from the same authenticator entry you sign in with.');
      await t.type('css:[aria-labelledby="stepup-title"] input', await t.code(c.totp), { delay: 120 });
      await t.key('Enter');
      await new Promise((r) => setTimeout(r, 1500));
      return 'stepup';
    }
    if (kind === 'server') {
      if (caption) await t.say('Actions that change the server itself ask for the <b>“Behemoth server actions”</b> code from your authenticator.');
      await t.type('css:input[aria-label="Server code"]', await t.code(c.opsTotp), { delay: 120 });
      await t.click('css:form[aria-labelledby="srv-code-title"] button[type=submit]', { pause: 1800 });
      return 'server';
    }
    await new Promise((r) => setTimeout(r, 300));
  }
  return null;
}
module.exports.answerCodes = answerCodes;

// ---- the Mac test stack (Vessels + AI: Docker Desktop runs the containers) ---------------
const STACK = 'http://localhost:5055';
const STACK_DIR = process.env.TUT_STACK_DIR || '';

/** The test stack (it signs in by itself — DEV_SKIP_LOGIN), a clean desktop, apps switched on. */
async function stackSignIn(t, apps = []) {
  await t.nav(`${STACK}/`, 3500);
  for (const id of apps) await t.eval(`fetch('/api/apps/${id}', { method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ enabled: true }) }).then((r) => r.status)`);
  if (apps.length) await t.nav(`${STACK}/`, 3000);
  await t.closeAll();
}

/** The test stack's server-code dialog: its stand-in code (server-code.txt next to its start.sh). */
async function answerStackCode(t) {
  if (!STACK_DIR) throw new Error('TUT_STACK_DIR (the AI test stack folder) is not set');
  const code = fs.readFileSync(path.join(STACK_DIR, 'server-code.txt'), 'utf8').trim();
  const open = await t.eval(`!!(document.querySelector('input[aria-label="Server code"]')?.offsetParent)`);
  if (!open) return false;
  await t.say('Containers that can affect the server ask for the <b>server actions</b> code.');
  await t.type('css:input[aria-label="Server code"]', code, { delay: 120 });
  await t.click('css:form[aria-labelledby="srv-code-title"] button[type=submit]', { pause: 1800 });
  return true;
}

module.exports.STACK = STACK;
module.exports.stackSignIn = stackSignIn;
module.exports.answerStackCode = answerStackCode;


/** Not recorded: the step-up for API calls a scene's set-up makes (the sign-in code). */
async function stepUp(t) {
  const code = await t.code(creds().totp);
  return t.eval(`fetch('/api/auth/step-up', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ code: ${JSON.stringify(code)} }) }).then((r) => r.status)`);
}
module.exports.stepUp = stepUp;
