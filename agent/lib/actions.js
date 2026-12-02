/**
 * =============================================================================
 * agent/lib/actions.js — Everything Behemoth can ask this agent to do
 * =============================================================================
 *   command            code?  what
 *   status             no     version, allow-list, firewall backend, sources
 *   inspect            no     does a path exist / what is it (the Sites
 *                             wizard's checks) — never file CONTENTS, except
 *                             the first line of a *.example file (to see
 *                             "# @behemoth-env 1")
 *   approve            YES    add a site / deploy config to the allow-list
 *   remove             YES    take one off
 *   env.read           no     an APPROVED site's .env / .env.example
 *   env.write          YES    replace an approved site's .env (atomic, owner
 *                             + mode kept, backup kept here)
 *   service.restart    no     restart an approved site's process
 *   service.status     no     is it running?
 *   log.tail           no     the last lines of an APPROVED site's log (they
 *                             are shipped to the SOC anyway) — the Agents
 *                             app's test console
 *   deploy.run         YES    run an approved deploy config (systemd-run,
 *                             as its user); the log streams to Behemoth
 *   firewall.block / .unblock / .list    no   (firewall.js safety rules)
 *
 * "no code" never means "anything": every command only works on what's on
 * the allow-list, which only an agent code can change.
 * =============================================================================
 */

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const allow = require('./allow');
const firewall = require('./firewall');
const sources = require('./sources');
const selfUpdate = require('./update');
const { PATHS, VERSION, fail, log, run } = require('./util');

const MAX_ENV = 256 * 1024;
const UNIT_RE = /^behemoth-agent-deploy-\d{10,}\.service$/;

const site = (id) => {
  const e = allow.get(id, 'site');
  if (!e) throw fail(404, "That site isn't approved on this server (Sites app → Approve on its agent).", 'NOT_APPROVED');
  return e;
};

// ---- env files ----------------------------------------------------------------
function envRead({ siteId, which }) {
  const e = site(siteId);
  const p = which === 'example' ? e.envExample : e.envFile;
  if (!p) throw fail(400, `This site has no ${which === 'example' ? '.env.example' : '.env'} approved.`);
  let text = '';
  try {
    const st = fs.lstatSync(p);
    if (!st.isFile()) throw fail(400, `${p} is not a regular file.`);
    if (st.size > MAX_ENV) throw fail(400, `${p} is too big for an env file.`);
    text = fs.readFileSync(p, 'utf8');
  } catch (err) {
    if (err.status) throw err;
    if (err.code !== 'ENOENT') throw fail(500, `Can't read ${p}: ${err.code}`);
  }
  return { path: p, text, sha: crypto.createHash('sha256').update(text).digest('hex') };
}

function envWrite({ siteId, text, expectSha, code }, who) {
  const e = site(siteId);
  if (!e.envFile) throw fail(400, 'This site has no .env approved.');
  const body = String(text ?? '');
  if (Buffer.byteLength(body) > MAX_ENV || body.includes('\0')) throw fail(400, 'That is not a sane env file.');
  allow.checkCode(code, who);
  const p = e.envFile;
  let old = '';
  let st = null;
  try {
    st = fs.lstatSync(p);
    if (!st.isFile()) throw fail(400, `${p} is not a regular file.`);
    old = fs.readFileSync(p, 'utf8');
  } catch (err) {
    if (err.status) throw err;
  }
  // Someone changed it since Behemoth read it → don't overwrite their change.
  if (expectSha && crypto.createHash('sha256').update(old).digest('hex') !== expectSha) throw fail(409, `${p} was changed on the server since it was loaded — reload and try again.`, 'STALE');
  const dir = path.join(PATHS.envBackups, siteId);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  fs.writeFileSync(path.join(dir, `${Date.now()}.env`), old, { mode: 0o600 });
  for (const f of fs.readdirSync(dir).sort().slice(0, -20)) fs.rmSync(path.join(dir, f), { force: true });
  // Same owner + mode as before (default: the site folder's owner, 0640).
  const owner = st || fs.statSync(e.root);
  const tmp = `${p}.behemoth-${process.pid}.tmp`;
  fs.writeFileSync(tmp, body, { mode: st ? st.mode & 0o777 : 0o640 });
  fs.chownSync(tmp, owner.uid, owner.gid);
  fs.renameSync(tmp, p);
  log(`${who}: wrote ${p} (${Buffer.byteLength(body)} bytes)`);
  return { path: p, sha: crypto.createHash('sha256').update(body).digest('hex') };
}

// ---- the site's process -----------------------------------------------------------
async function service({ siteId }, action, who) {
  const p = site(siteId).process;
  if (!p || p.kind === 'none') throw fail(400, 'No process is set for this site.');
  let r;
  if (p.kind === 'systemd') {
    r = action === 'restart' ? await run('systemctl', ['restart', p.name], { timeout: 120_000 }) : await run('systemctl', ['is-active', p.name]);
  } else if (p.kind === 'docker') {
    r = action === 'restart' ? await run('docker', ['restart', p.name], { timeout: 120_000 }) : await run('docker', ['inspect', '--format', '{{.State.Status}}', p.name]);
  } else {
    // PM2 lives in its user's home: run it as that user (runuser keeps it simple).
    r = await run('runuser', ['-u', p.user, '--', 'pm2', action === 'restart' ? 'restart' : 'describe', p.name], { timeout: 120_000 });
  }
  if (action === 'restart') {
    if (!r.ok) throw fail(500, `Restarting ${p.kind} "${p.name}" failed: ${(r.stderr || r.stdout).trim().slice(0, 300)}`);
    log(`${who}: restarted ${p.kind} ${p.name}`);
    return { restarted: true, kind: p.kind, name: p.name };
  }
  return { kind: p.kind, name: p.name, running: r.ok && !/inactive|failed|exited|stopped/.test(r.stdout), state: r.stdout.trim().split('\n')[0].slice(0, 80) };
}

// ---- log tail (the test console) ----------------------------------------------------
function logTail({ siteId, index, lines }) {
  const e = site(siteId);
  const i = Math.max(0, Math.round(Number(index) || 0));
  const l = (e.logs || [])[i];
  if (!l) throw fail(404, `This site has no approved log #${i + 1}.`);
  const n = Math.min(Math.max(Math.round(Number(lines) || 50), 1), 200);
  let st;
  try {
    st = fs.statSync(l.path);
  } catch {
    return { path: l.path, lines: [], missing: true };
  }
  const len = Math.min(st.size, 64 * 1024);
  const buf = Buffer.alloc(len);
  const fd = fs.openSync(l.path, 'r');
  try {
    fs.readSync(fd, buf, 0, len, st.size - len);
  } finally {
    fs.closeSync(fd);
  }
  const all = buf.toString('utf8').split('\n').filter(Boolean);
  if (len < st.size) all.shift(); // the first one is probably cut
  return { path: l.path, lines: all.slice(-n).map((x) => x.slice(0, 2000)) };
}

// ---- deploys ---------------------------------------------------------------------
/**
 * Start an approved deploy as its own systemd unit (as its user), then follow
 * its journal and hand every new line to `report` until it ends.
 */
async function deployRun({ id, code, runId }, who, report) {
  const e = allow.get(id, 'deploy');
  if (!e) throw fail(404, "That deploy config isn't approved on this server.", 'NOT_APPROVED');
  await allow.checkScript(e.script, e.user); // still safe? (it may have changed since)
  await allow.checkRunSafety(e); // risky env names / a root run's working folder (entries approved earlier)
  allow.checkCode(code, who);
  const unit = `behemoth-agent-deploy-${Date.now()}.service`;
  const args = [
    '--unit', unit, '--quiet', '--property=KillMode=mixed', '--description=Behemoth deploy',
    `--uid=${e.user}`, `--working-directory=${e.cwd}`,
    ...Object.entries(e.env || {}).map(([k, v]) => `--setenv=${k}=${v}`),
    `--property=RuntimeMaxSec=${e.timeoutMin * 60}`,
    '--', e.script,
  ];
  const r = await run('systemd-run', args);
  if (!r.ok) throw fail(500, `Couldn't start the deploy: ${r.stderr.trim().slice(0, 300)}`);
  log(`${who}: deploy ${e.name || e.id}: ${e.script} as ${e.user} → ${unit}`);
  follow(unit, runId, report).catch((err) => log(`following ${unit} failed: ${err.message}`));
  return { unit };
}

async function follow(unit, runId, report) {
  if (!UNIT_RE.test(unit)) return;
  let cursor = null;
  for (;;) {
    await new Promise((res) => setTimeout(res, 2000));
    const show = await run('systemctl', ['show', unit, '--property=ActiveState,Result,ExecMainStatus', '--no-pager']);
    const props = Object.fromEntries(show.stdout.split('\n').filter(Boolean).map((l) => [l.slice(0, l.indexOf('=')), l.slice(l.indexOf('=') + 1)]));
    const jArgs = ['-u', unit, '-o', 'cat', '--no-pager', '--show-cursor', '-n', '5000'];
    if (cursor) jArgs.push(`--after-cursor=${cursor}`);
    const j = await run('journalctl', jArgs, { timeout: 20_000 });
    const lines = j.stdout.split('\n');
    const last = lines.length > 1 ? lines[lines.length - 2] : '';
    if (last.startsWith('-- cursor: ')) {
      cursor = last.slice(11);
      lines.splice(lines.length - 2, 1);
    }
    const fresh = lines.filter((l) => l !== '');
    // A unit that's gone (garbage-collected) or ended → done.
    const done = !props.ActiveState || props.ActiveState === 'inactive' || props.ActiveState === 'failed';
    const ok = props.Result === 'success' && Number(props.ExecMainStatus || 0) === 0;
    await report({ runId, unit, lines: fresh, done, status: done ? (ok ? 'success' : 'failed') : 'running', exitCode: props.ExecMainStatus != null ? Number(props.ExecMainStatus) : null });
    if (done) return;
  }
}

// ---- inspect (the Sites wizard's checks) ---------------------------------------
function inspect({ paths }) {
  return (Array.isArray(paths) ? paths : []).slice(0, 20).map((q) => {
    const out = { path: String(q?.path || '') };
    try {
      const p = allow.cleanPath(out.path, 'Path');
      const st = fs.statSync(p);
      out.exists = true;
      out.type = st.isDirectory() ? 'dir' : st.isFile() ? 'file' : 'other';
      out.size = st.isFile() ? st.size : null;
      // Only "# @behemoth-env 1"-style headers of example files — never secrets.
      if (q.firstLine && out.type === 'file' && /\.example$/i.test(p)) {
        const fd = fs.openSync(p, 'r');
        const buf = Buffer.alloc(200);
        const n = fs.readSync(fd, buf, 0, 200, 0);
        fs.closeSync(fd);
        out.firstLine = buf.subarray(0, n).toString('utf8').split('\n')[0];
      }
    } catch (err) {
      out.exists = false;
      out.error = err.status ? err.message : err.code === 'ENOENT' ? 'not found' : err.code || err.message;
    }
    return out;
  });
}

async function status(cfg) {
  return {
    version: VERSION,
    allow: allow.summary(),
    firewall: await firewall.detect(),
    sources: sources.current(cfg).map((s) => ({ id: s.id, path: s.path || null, format: s.format })),
  };
}

/** Run one command from Behemoth. → result data (or throws). */
async function dispatch(cmd, { cfg, report, api }) {
  const a = cmd.args || {};
  const who = `behemoth:${String(cmd.by || '?').slice(0, 60)}`;
  switch (cmd.type) {
    case 'status':
      return status(cfg);
    case 'inspect':
      return inspect(a);
    case 'approve':
      return allow.approve(a.entry, a.code, who);
    case 'remove':
      return allow.remove(a.id, a.code, who);
    case 'env.read':
      return envRead(a);
    case 'env.write':
      return envWrite(a, who);
    case 'service.restart':
      return service(a, 'restart', who);
    case 'service.status':
      return service(a, 'status', who);
    case 'log.tail':
      return logTail(a);
    case 'deploy.run':
      return deployRun(a, who, report);
    case 'firewall.block':
      return firewall.block(a, new URL(cfg.url).hostname, who);
    case 'firewall.unblock':
      return firewall.unblock(a, who);
    case 'firewall.list':
      return firewall.list();
    case 'hosting.apply':
    case 'hosting.remove':
      // Phase 16 is in the Go agent only (agent-go/hosting.go).
      throw fail(501, "Setting up a site's web server needs the Go agent — Agents → Updates switches this server to it with one press.", 'NEEDS_GO_AGENT');
    case 'agent.update':
      // Signed releases only, newer only, with a 60 s rollback (lib/update.js).
      return selfUpdate.update(a, api, who);
    default:
      throw fail(400, `Unknown command "${cmd.type}".`);
  }
}

module.exports = { dispatch, status };
