#!/usr/bin/env node
/**
 * =============================================================================
 * ops-helper/update.js — The update RUNNER (the Updates app)
 * =============================================================================
 * One program does the updates, in a fixed order — each step only when the
 * plan asks for it:
 *
 *   1. apt      'security' → unattended-upgrade (Ubuntu's security pockets
 *               only); 'all' → apt-get upgrade (keeps existing config
 *               files: --force-confold). Root only.
 *   2. node     apt-get install --only-upgrade nodejs (the NodeSource repo
 *               install.sh set up) — then the Node processes are restarted
 *               so they run on it: Behemoth itself + every site whose
 *               process is a systemd unit or a PM2 app. Root only.
 *   3. npm      per site: `npm audit fix` — SAFE fixes only, never --force
 *               (no major / breaking upgrades), production dependencies.
 *               Runs AS THE OWNER of the site's folder (never root: npm runs
 *               the packages' install scripts). Before: package.json +
 *               package-lock.json are copied aside. After: `npm ls` must be
 *               clean, the site's process is restarted and its health URL
 *               must answer — otherwise the files are put back, `npm ci`
 *               reinstalls the old tree and the process is restarted again.
 *   4. reboot   in N minutes, when asked (and only if one is needed, unless
 *               "always"). Root only.
 *   PM2 is NEVER left down: after apt and node, every pm2-<user> unit that
 *   was active before is checked and restarted if it stopped (a lesson from
 *   2026-11-12: needrestart restarted pm2 mid-update and it didn't return).
 *
 * WHO RUNS IT:
 *   - the root ops helper (a real server), in a transient systemd unit,
 *     the plan in BHM_UPDATE (checked by helper.js first — paths, owners,
 *     process names; the person typed the server code);
 *   - Behemoth itself (development / Docker): `node update.js` with the plan
 *     on stdin — npm steps only, and only for folders its own user owns.
 *
 * THE PLAN: { apt: null|'security'|'all', node: bool,
 *   npm: [{ site, dir, owner (uid — set by the helper from the folder),
 *           process: { kind: systemd|pm2|none, name }, healthUrl }],
 *   reboot: null | { minutes, always }, behemothUnit: 'behemoth' }
 * OUTPUT: JSON lines like the backup runner — { t: 'log' | 'step' |
 * 'result' | 'error' }. Exit 0 = every step OK, 1 = something failed (the
 * result says what).
 * =============================================================================
 */

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');

const SAFE_PATH = '/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin:/opt/homebrew/bin';
const out = (o) => process.stdout.write(`${JSON.stringify({ ...o, at: Date.now() })}\n`);
const say = (msg) => out({ t: 'log', msg });
const isRoot = process.getuid?.() === 0;

function run(cmd, args, { env = {}, uid, gid, cwd, timeout = 30 * 60_000, quiet = false } = {}) {
  return new Promise((resolve) => {
    const p = spawn(cmd, args, { cwd, uid, gid, env: { PATH: SAFE_PATH, LANG: 'C', ...env }, stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    const timer = setTimeout(() => p.kill('SIGTERM'), timeout);
    const pipe = (d, isErr) => {
      const s = d.toString('utf8');
      if (isErr) stderr += s;
      else stdout += s.length + stdout.length > 32 * 1024 * 1024 ? '' : s;
      if (!quiet) for (const l of s.split('\n')) if (l.trim()) say(l.trim().slice(0, 400));
    };
    p.stdout.on('data', (d) => pipe(d, false));
    p.stderr.on('data', (d) => pipe(d, true));
    p.on('error', (err) => {
      clearTimeout(timer);
      resolve({ ok: false, code: -1, stdout, stderr: err.message });
    });
    p.on('close', (code) => {
      clearTimeout(timer);
      resolve({ ok: code === 0, code, stdout, stderr });
    });
  });
}

const hasSystemd = () => fs.existsSync('/run/systemd/system');

// -----------------------------------------------------------------------------
// Processes: restart + "never leave PM2 down"
// -----------------------------------------------------------------------------
async function activePm2Units() {
  if (!hasSystemd()) return [];
  const r = await run('systemctl', ['list-units', '--type=service', '--state=active', '--no-legend', '--plain', 'pm2-*'], { quiet: true });
  return r.stdout
    .split('\n')
    .map((l) => l.split(/\s+/)[0])
    .filter((u) => /^pm2-[\w.-]+\.service$/.test(u));
}

/** Units that were active before: still active? Restart any that stopped. */
async function keepPm2Up(before) {
  for (const unit of before) {
    const a = await run('systemctl', ['is-active', unit], { quiet: true });
    if (a.stdout.trim() === 'active') continue;
    say(`${unit} stopped during the update — starting it again.`);
    await run('systemctl', ['restart', unit], { quiet: true, timeout: 120_000 });
    const user = unit.replace(/^pm2-|\.service$/g, '');
    await run('runuser', ['-u', user, '--', 'pm2', 'resurrect'], { quiet: true, timeout: 120_000 });
  }
}

async function restartProcess(p, owner) {
  if (!p || p.kind === 'none' || !p.name) return { ok: true, skipped: true };
  if (p.kind === 'systemd') {
    if (!hasSystemd()) return { ok: true, skipped: true };
    const r = await run('systemctl', ['restart', `${p.name}.service`], { quiet: true, timeout: 120_000 });
    return { ok: r.ok, error: r.stderr.trim().slice(0, 200) };
  }
  if (p.kind === 'pm2') {
    // As the folder's owner (PM2 is per user); as ourselves when not root.
    const args = ['restart', p.name, '--update-env'];
    const r = isRoot ? await run('runuser', ['-u', owner.name, '--', 'pm2', ...args], { quiet: true, timeout: 120_000 }) : await run('pm2', args, { quiet: true, timeout: 120_000 });
    return { ok: r.ok, error: r.stderr.trim().slice(0, 200) };
  }
  return { ok: true, skipped: true };
}

/** A health URL answering 2xx/3xx within ~30 s (a restart can take a moment). */
async function healthy(url) {
  if (!url) return { ok: true, skipped: true };
  let last = null;
  for (let i = 0; i < 6; i += 1) {
    try {
      const res = await fetch(url, { redirect: 'manual', signal: AbortSignal.timeout(5000) });
      await res.body?.cancel();
      last = { ok: res.status >= 200 && res.status < 400, status: res.status };
      if (last.ok) return last;
    } catch (err) {
      last = { ok: false, error: String(err.cause?.code || err.message).slice(0, 120) };
    }
    await new Promise((r) => setTimeout(r, 5000));
  }
  return last;
}

// -----------------------------------------------------------------------------
// Steps
// -----------------------------------------------------------------------------
async function stepApt(mode) {
  out({ t: 'step', step: 'apt', mode });
  const env = { DEBIAN_FRONTEND: 'noninteractive', NEEDRESTART_MODE: 'l' }; // needrestart: list only, never restart things itself
  const u = await run('apt-get', ['update'], { env });
  if (!u.ok) return { ok: false, error: `apt-get update failed: ${u.stderr.trim().slice(-200)}` };
  const r = mode === 'all' ? await run('apt-get', ['-y', '-o', 'Dpkg::Options::=--force-confdef', '-o', 'Dpkg::Options::=--force-confold', 'upgrade'], { env }) : await run('unattended-upgrade', ['-v'], { env });
  return r.ok ? { ok: true } : { ok: false, error: `${mode === 'all' ? 'apt-get upgrade' : 'unattended-upgrade'} failed: ${r.stderr.trim().slice(-300)}` };
}

async function stepNode(plan) {
  out({ t: 'step', step: 'node' });
  const before = (await run('node', ['--version'], { quiet: true })).stdout.trim();
  const r = await run('apt-get', ['install', '-y', '--only-upgrade', 'nodejs'], { env: { DEBIAN_FRONTEND: 'noninteractive', NEEDRESTART_MODE: 'l' } });
  if (!r.ok) return { ok: false, error: `apt-get install nodejs failed: ${r.stderr.trim().slice(-300)}` };
  const after = (await run('node', ['--version'], { quiet: true })).stdout.trim();
  if (before === after) {
    say(`Node.js is already the newest available (${after}).`);
    return { ok: true, from: before, to: after, restarted: [] };
  }
  say(`Node.js ${before} → ${after}: restarting the Node processes.`);
  const restarted = [];
  for (const s of plan.npmSites || []) {
    const rr = await restartProcess(s.process, s.owner);
    if (!rr.skipped) restarted.push({ site: s.site, ok: rr.ok });
  }
  // Behemoth itself last (this unit isn't a child of it, so it survives).
  if (hasSystemd() && plan.behemothUnit) await run('systemctl', ['restart', `${plan.behemothUnit}.service`], { quiet: true, timeout: 120_000 });
  return { ok: true, from: before, to: after, restarted };
}

async function stepNpm(s) {
  out({ t: 'step', step: 'npm', site: s.site });
  const asOwner = isRoot ? { uid: s.owner.uid, gid: s.owner.gid } : {};
  const env = { HOME: s.owner.home || os.tmpdir(), npm_config_update_notifier: 'false', npm_config_fund: 'false' };
  const audit = async () => {
    const r = await run('npm', ['audit', '--omit=dev', '--json'], { cwd: s.dir, env, ...asOwner, quiet: true, timeout: 5 * 60_000 });
    try {
      const j = JSON.parse(r.stdout || '{}');
      return j.metadata?.vulnerabilities?.total ?? null;
    } catch {
      return null;
    }
  };
  if (!fs.existsSync(path.join(s.dir, 'package-lock.json'))) {
    say(`${s.site}: no package-lock.json — npm audit needs one (skipped).`);
    return { site: s.site, ok: true, skipped: 'no package-lock.json' };
  }
  const before = await audit();
  if (before === 0) {
    say(`${s.site}: nothing to fix.`);
    return { site: s.site, ok: true, before: 0, after: 0 };
  }
  // Keep the current manifest aside, to put it back if anything goes wrong.
  const keep = fs.mkdtempSync(path.join(os.tmpdir(), 'bhm-npm-'));
  for (const f of ['package.json', 'package-lock.json']) if (fs.existsSync(path.join(s.dir, f))) fs.copyFileSync(path.join(s.dir, f), path.join(keep, f));
  const rollback = async (why) => {
    say(`${s.site}: ${why} — putting the old package files back.`);
    for (const f of ['package.json', 'package-lock.json']) if (fs.existsSync(path.join(keep, f))) fs.copyFileSync(path.join(keep, f), path.join(s.dir, f));
    await run('npm', ['ci', '--omit=dev'], { cwd: s.dir, env, ...asOwner, timeout: 15 * 60_000 });
    await restartProcess(s.process, s.owner);
    fs.rmSync(keep, { recursive: true, force: true });
    return { site: s.site, ok: false, before, error: why, rolledBack: true };
  };
  try {
    const fix = await run('npm', ['audit', 'fix', '--omit=dev'], { cwd: s.dir, env, ...asOwner, timeout: 15 * 60_000 });
    // npm audit fix exits 1 when some vulnerabilities REMAIN (no safe fix) — not a failure.
    if (!fix.ok && !/npm audit fix --force|vulnerabilit/i.test(fix.stdout + fix.stderr)) return await rollback(`npm audit fix failed (${fix.stderr.trim().slice(-160)})`);
    const ls = await run('npm', ['ls', '--omit=dev', '--depth=0'], { cwd: s.dir, env, ...asOwner, quiet: true });
    if (!ls.ok) return await rollback(`the dependency tree is broken after the fix (${ls.stderr.trim().slice(-160)})`);
    const rr = await restartProcess(s.process, s.owner);
    if (!rr.ok) return await rollback(`restarting ${s.process.name} failed (${rr.error})`);
    const h = await healthy(s.healthUrl);
    if (!h.ok) return await rollback(`the site isn't healthy after the fix (${h.status ? `HTTP ${h.status}` : h.error})`);
    const after = await audit();
    fs.rmSync(keep, { recursive: true, force: true });
    say(`${s.site}: ${before ?? '?'} → ${after ?? '?'} vulnerabilities.`);
    return { site: s.site, ok: true, before, after };
  } catch (err) {
    return rollback(`unexpected: ${err.message}`);
  }
}

async function stepReboot(r) {
  out({ t: 'step', step: 'reboot' });
  const needed = fs.existsSync('/var/run/reboot-required');
  if (!needed && !r.always) {
    say('No reboot needed.');
    return { ok: true, rebooting: false };
  }
  const x = await run('shutdown', ['-r', `+${r.minutes}`, 'Behemoth: reboot after updates'], { quiet: true });
  return x.ok ? { ok: true, rebooting: true, inMinutes: r.minutes } : { ok: false, error: `shutdown failed: ${x.stderr.trim().slice(0, 200)}` };
}

// -----------------------------------------------------------------------------
// Entry
// -----------------------------------------------------------------------------
function readStdin() {
  return new Promise((resolve) => {
    let s = '';
    process.stdin.on('data', (d) => (s += d));
    process.stdin.on('end', () => resolve(s));
  });
}

async function main() {
  const plan = JSON.parse(process.env.BHM_UPDATE || (await readStdin()) || '{}');
  if (!isRoot && (plan.apt || plan.node || plan.reboot)) throw new Error('Ubuntu, Node.js and reboot updates need the root ops helper (a real server).');
  // Owners: names for runuser / HOME (the helper sets uid / gid from the folder).
  for (const s of plan.npm || []) {
    if (!isRoot) s.owner = { uid: process.getuid(), gid: process.getgid(), name: os.userInfo().username, home: os.homedir() };
    else if (!s.owner?.name) throw new Error(`${s.site}: no owner.`);
  }
  plan.npmSites = plan.npm || [];
  const pm2Before = isRoot ? await activePm2Units() : [];
  const result = { apt: null, node: null, npm: [], reboot: null };
  let ok = true;
  if (plan.apt) {
    result.apt = await stepApt(plan.apt);
    ok = ok && result.apt.ok;
    await keepPm2Up(pm2Before);
  }
  if (plan.node && ok) {
    result.node = await stepNode(plan);
    ok = ok && result.node.ok;
    await keepPm2Up(pm2Before);
  }
  for (const s of plan.npm || []) {
    const r = await stepNpm(s);
    result.npm.push(r);
    ok = ok && r.ok;
  }
  if (plan.reboot) result.reboot = await stepReboot(plan.reboot);
  out({ t: 'result', ok, ...result });
  if (!ok) out({ t: 'error', msg: [result.apt?.error, result.node?.error, ...result.npm.filter((r) => !r.ok).map((r) => `${r.site}: ${r.error}`)].filter(Boolean).join(' · ') || 'a step failed' });
  return ok;
}

if (require.main === module) {
  main().then(
    (ok) => process.exit(ok ? 0 : 1),
    (err) => {
      out({ t: 'error', msg: err.message });
      process.exit(1);
    },
  );
}
