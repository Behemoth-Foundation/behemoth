/**
 * =============================================================================
 * agent/lib/update.js — The agent updates ITSELF (signed, with rollback)
 * =============================================================================
 * Behemoth asks ("agent.update"); the agent does the rest on its own terms:
 *
 *   1. fetch /agent/release.json from ITS Behemoth (pinned TLS) and check the
 *      release signature against the keys built into this agent
 *      (lib/release.js) — never a key Behemoth supplies.
 *   2. only a NEWER version (no downgrades: an old signed release can't be
 *      replayed to bring back an old bug).
 *   3. fetch the bundle, unpack it to /opt/behemoth-agent.next and check the
 *      folder holds exactly the signed files (every SHA-256, nothing extra).
 *   4. note the update (/var/lib/behemoth-agent/update.json), swap the
 *      folders (current → .prev, .next → current) and arm the WATCHDOG:
 *      a systemd timer that, 60 s later, runs rollback.js from the OLD copy.
 *   5. the agent exits; systemd starts the new version. Its first good poll
 *      calls confirm(): the note is cleared and the watchdog stopped.
 *      No good poll within 60 s → rollback.js puts the old copy back and
 *      restarts it, and the next poll tells Behemoth "rolled back".
 *
 * /opt/behemoth-agent.prev stays for a manual roll back.
 *
 * SWITCH TO THE GO AGENT ({ flavor: 'go' }): the same steps with the Go
 * agent's signed release for this machine (/agent/go/linux-<arch>/…, one
 * binary, product behemoth-agent-go-linux-<arch>) — plus the service unit
 * and the `behemoth-agent` command are switched to the binary. Their old
 * versions are kept in the state folder and rollback.js puts them back too.
 * The Go agent uses the same /etc/behemoth-agent: key, code and approvals
 * carry over. Its first good poll confirms (agent-go/update.go).
 * =============================================================================
 */

const fs = require('node:fs');
const path = require('node:path');
const release = require('./release');
const { PATHS, VERSION, fail, log, run, readJson, writeJsonAtomic } = require('./util');

const PRODUCT = 'behemoth-agent-node';
const DEST = path.resolve(__dirname, '..'); // where this agent runs from (/opt/behemoth-agent)
const NEXT = `${DEST}.next`;
const PREV = `${DEST}.prev`;
const PENDING = path.join(PATHS.state, 'update.json'); // { from, to, at, deadline, by }
const RESULT = path.join(PATHS.state, 'update-result.json'); // the last outcome
const WATCHDOG = 'behemoth-agent-rollback';
const DEADLINE_MS = 60_000;

const hasSystemd = () => fs.existsSync('/run/systemd/system');

const UNIT = '/etc/systemd/system/behemoth-agent.service';
const CMD = '/usr/local/sbin/behemoth-agent';
const UNIT_BACKUP = path.join(PATHS.state, 'switch-unit.prev');
const CMD_BACKUP = path.join(PATHS.state, 'switch-cmd.prev');

/** linux-amd64 / linux-arm64 — which Go build this machine needs. */
const goTarget = () => `${process.platform}-${{ x64: 'amd64', arm64: 'arm64' }[process.arch] || process.arch}`;

/** The Go agent's unit (= agent-go/install.sh). */
const GO_UNIT = `# Behemoth agent (Go) — switched over from the Node agent by its self-update
# (agent/lib/update.js); the same unit agent-go/install.sh writes.
[Unit]
Description=Behemoth agent
After=network-online.target
Wants=network-online.target

[Service]
Type=simple
ExecStart=${DEST}/behemoth-agent run
WorkingDirectory=${DEST}
Restart=always
RestartSec=5
RestartPreventExitStatus=78
NoNewPrivileges=yes
PrivateTmp=yes
ProtectKernelModules=yes
ProtectClock=yes
ProtectHostname=yes
LockPersonality=yes
RestrictSUIDSGID=yes
RestrictRealtime=yes
UMask=0077

[Install]
WantedBy=multi-user.target
`;

/**
 * Update to the release Behemoth offers. `api` = the agent's signed client.
 * → { from, to, restart: true } — agent.js exits after replying.
 */
async function update({ version, flavor }, api, who) {
  const toGo = flavor === 'go';
  // Without systemd nothing would restart us or arm the watchdog. Tests run
  // the agent under their own restart loop and say so.
  const supervised = process.env.BEHEMOTH_AGENT_SUPERVISED === '1';
  if (!hasSystemd() && !supervised) throw fail(409, 'Self-update needs systemd (behemoth-agent.service).', 'NO_SYSTEMD');
  const pending = readJson(PENDING);
  if (pending && Date.now() < Number(pending.deadline || 0) + 30_000) throw fail(409, `An update to ${pending.to} is already in progress.`, 'UPDATE_RUNNING');

  // 1–2. The signed release.
  if (toGo && process.platform !== 'linux') throw fail(409, 'Switching to the Go agent is for Linux servers.', 'NOT_LINUX');
  const base = toGo ? `/agent/go/${goTarget()}` : '/agent';
  const doc = await api.request('GET', `${base}/release.json`);
  const m = release.verify(doc, toGo ? `behemoth-agent-go-${goTarget()}` : PRODUCT);
  if (version && String(version) !== m.version) throw fail(409, `Behemoth offers ${m.version}, not ${version}.`, 'VERSION_MISMATCH');
  // A switch may keep the same version number (Node 0.2.0 → Go 0.2.0); an update must be newer.
  if (release.compareVersions(m.version, VERSION) < (toGo ? 0 : 1)) throw fail(409, `This agent already runs ${VERSION} (Behemoth offers ${m.version}) — nothing to do.`, 'UP_TO_DATE');
  if (toGo && (Object.keys(m.files).length !== 1 || !m.files['behemoth-agent'])) throw fail(403, 'A Go agent release is exactly one file: behemoth-agent.', 'BAD_RELEASE');

  fs.mkdirSync(PATHS.state, { recursive: true, mode: 0o700 });
  fs.rmSync(NEXT, { recursive: true, force: true });
  fs.mkdirSync(NEXT, { mode: 0o755 });
  if (toGo) {
    // 3 (Go). The one binary → .next/behemoth-agent, checked.
    try {
      const bin = await api.request('GET', `${base}/behemoth-agent`, undefined, { raw: true, maxBytes: 128 * 1024 * 1024, timeout: 120_000 });
      fs.writeFileSync(path.join(NEXT, 'behemoth-agent'), bin, { mode: 0o755 });
      release.checkFolder(NEXT, m);
    } catch (err) {
      fs.rmSync(NEXT, { recursive: true, force: true });
      throw err;
    }
    return swap(m, who, { toGo: true });
  }

  // 3. The bundle → .next, checked file by file.
  const buf = await api.request('GET', '/agent/behemoth-agent.tar.gz', undefined, { raw: true, maxBytes: 64 * 1024 * 1024, timeout: 120_000 });
  const tgz = path.join(PATHS.state, 'update.tar.gz');
  fs.writeFileSync(tgz, buf, { mode: 0o600 });
  try {
    // The tarball holds agent/…; --no-same-owner: everything root's; GNU tar
    // drops leading "/" and refuses to write through "..".
    const x = await run('tar', ['-xzf', tgz, '-C', NEXT, '--strip-components=1', '--no-same-owner', '--no-same-permissions'], { timeout: 60_000 });
    if (!x.ok) throw fail(502, `Couldn't unpack the update: ${x.stderr.trim().slice(0, 200)}`, 'BAD_BUNDLE');
    release.checkFolder(NEXT, m);
    await run('chmod', ['-R', 'go-w', NEXT]);
  } catch (err) {
    fs.rmSync(NEXT, { recursive: true, force: true });
    throw err;
  } finally {
    fs.rmSync(tgz, { force: true });
  }

  return swap(m, who, { toGo: false });
}

/** 4. Note it, swap, arm the watchdog (from the OLD copy — known good). */
async function swap(m, who, { toGo }) {
  const note = { from: VERSION, to: m.version, at: new Date().toISOString(), deadline: Date.now() + DEADLINE_MS, by: who, ...(toGo ? { switchTo: 'go', fromFlavor: 'node' } : {}) };
  writeJsonAtomic(PENDING, note);
  fs.rmSync(PREV, { recursive: true, force: true });
  fs.renameSync(DEST, PREV);
  fs.renameSync(NEXT, DEST);
  if (toGo) {
    // The service + the command now start the binary (old ones kept for rollback.js).
    if (fs.existsSync(UNIT)) fs.copyFileSync(UNIT, UNIT_BACKUP);
    if (fs.existsSync(CMD)) fs.copyFileSync(CMD, CMD_BACKUP);
    if (hasSystemd()) {
      fs.writeFileSync(`${UNIT}.tmp`, GO_UNIT, { mode: 0o644 });
      fs.renameSync(`${UNIT}.tmp`, UNIT);
      await run('systemctl', ['daemon-reload']);
    }
    if (fs.existsSync(path.dirname(CMD))) {
      fs.rmSync(CMD, { force: true });
      fs.symlinkSync(path.join(DEST, 'behemoth-agent'), CMD);
    }
  }
  if (hasSystemd()) {
    await run('systemctl', ['stop', `${WATCHDOG}.timer`, `${WATCHDOG}.service`]);
    await run('systemctl', ['reset-failed', `${WATCHDOG}.timer`, `${WATCHDOG}.service`]);
    const t = await run('systemd-run', [`--unit=${WATCHDOG}`, `--on-active=${DEADLINE_MS / 1000}`, '--timer-property=AccuracySec=1s', '--description=Behemoth agent: roll back a failed update', '/usr/bin/env', 'node', path.join(PREV, 'rollback.js')]);
    if (!t.ok) {
      // No watchdog → don't risk it: put the old copy straight back.
      fs.renameSync(DEST, NEXT);
      fs.renameSync(PREV, DEST);
      fs.rmSync(NEXT, { recursive: true, force: true });
      fs.rmSync(PENDING, { force: true });
      if (toGo) restoreSwitch(); // the unit + command back too
      throw fail(500, `Couldn't arm the rollback watchdog: ${t.stderr.trim().slice(0, 200)}`, 'NO_WATCHDOG');
    }
  }
  log(`${toGo ? 'switching to the Go agent' : 'updating'} ${VERSION} → ${m.version} (asked by ${who}); restarting into the new version`);
  return { from: VERSION, to: m.version, flavor: toGo ? 'go' : 'node', restart: true, deadlineSeconds: DEADLINE_MS / 1000 };
}

/** Put the Node agent's unit + command back (a failed switch). Used by rollback.js too. */
function restoreSwitch() {
  if (fs.existsSync(UNIT_BACKUP)) {
    fs.copyFileSync(UNIT_BACKUP, UNIT);
    fs.rmSync(UNIT_BACKUP, { force: true });
    if (hasSystemd()) require('node:child_process').execFileSync('systemctl', ['daemon-reload'], { stdio: 'ignore', timeout: 30_000 });
  }
  if (fs.existsSync(CMD_BACKUP)) {
    fs.rmSync(CMD, { force: true });
    fs.copyFileSync(CMD_BACKUP, CMD);
    fs.chmodSync(CMD, 0o755);
    fs.rmSync(CMD_BACKUP, { force: true });
  }
}

/** After the first good poll: the running version is the new one → keep it. */
async function confirm() {
  const p = readJson(PENDING);
  if (!p) return;
  if (p.to !== VERSION) return; // the old copy is running (rollback.js clears the note)
  if (p.switchTo === 'go') return; // only the Go agent can confirm a switch to itself
  writeJsonAtomic(RESULT, { status: 'updated', from: p.from, to: p.to, at: new Date().toISOString() });
  fs.rmSync(PENDING, { force: true });
  if (hasSystemd()) await run('systemctl', ['stop', `${WATCHDOG}.timer`, `${WATCHDOG}.service`]);
  log(`update to ${p.to} confirmed (Behemoth reached) — the watchdog is off`);
}

/** The last outcome, for the poll (Behemoth shows it). */
const lastResult = () => readJson(RESULT);

module.exports = { update, confirm, lastResult, restoreSwitch, goTarget, PRODUCT, PENDING, RESULT, DEST, PREV };
