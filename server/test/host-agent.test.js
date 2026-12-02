/**
 * =============================================================================
 * test/host-agent.test.js — Behemoth in Docker gets its host back (Phase 18b)
 * =============================================================================
 * Behemoth here pretends to run in a container (BEHEMOTH_CONTAINER=true).
 * The Linux build of agent-go/ runs as root in a throwaway container (as in
 * agents-go.test.js) and is made "Behemoth's host" with its own code. Then:
 *   - before that: the host.* commands don't exist (NOT_HOST)
 *   - Services: the host's units through the agent; nginx can't be
 *     stopped (refused BEFORE the code); a wrong code is refused; a restart
 *     with the code reaches systemctl
 *   - Updates: mode "host", the host's apt list; a security update + reboot
 *     runs in a unit and its log streams into the run (like an agent deploy)
 *   - the firewall: the host is a network target; a SOC-style block lands in
 *     the agent's real nftables set and is lifted again
 *   - "Stop using it" takes the entry off the agent → NOT_HOST again.
 * The container has no systemd: small STUB scripts in /usr/local/sbin (first
 * on the agent's PATH) stand in for systemctl / systemd-run / journalctl /
 * apt / apt-get / unattended-upgrade / shutdown, and write down every call —
 * so this checks what the agent ASKS the system to do, not systemd itself
 * (that part is for the real-server tests, Phase 20).
 * Needs Docker + Go (skipped without them) and the throwaway MongoDB.
 * =============================================================================
 */

const BASE = process.env.TEST_MONGODB_URI || 'mongodb://127.0.0.1:27099';
process.env.BEHEMOTH_MONGODB_URI = `${BASE}/bhm_test_host_agent`;
process.env.NODE_ENV = 'development';
process.env.BEHEMOTH_CONTAINER = 'true'; // Behemoth "in Docker"

const { test } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const https = require('node:https');
const { execFileSync, spawnSync } = require('node:child_process');
const { alsoOnDockerBridge } = require('./helpers/docker-bridge');

const R = path.join(__dirname, '..', '..');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const IMAGE = 'behemoth-test-agent-web:26'; // built by agents-go.test.js (nftables + nginx)
const NAME = `bhm-test-host-agent-${process.pid}`;
const work = fs.mkdtempSync(path.join(os.tmpdir(), 'bhm-host-agent-'));
const docker = (...args) => spawnSync('docker', args, { encoding: 'utf8', timeout: 300_000 });
const dockerAsync = (...args) =>
  new Promise((resolve) => {
    require('node:child_process').execFile('docker', args, { encoding: 'utf8', timeout: 120_000 }, (err, stdout, stderr) => resolve({ status: err ? err.code || 1 : 0, stdout, stderr }));
  });

// ---- The stand-ins for systemd + apt (each writes its call to /tmp/calls) ----------
const STUBS = {
  systemctl: `#!/bin/sh
echo "systemctl $*" >> /tmp/calls
case "$1" in
  show)
    case "$2" in
      behemoth-agent-deploy-*)
        if [ -f /tmp/upgrade-done ]; then echo ActiveState=inactive; else echo ActiveState=active; fi
        echo Result=success; echo ExecMainStatus=0; exit 0 ;;
    esac
    for u in "$@"; do case "$u" in *.service)
      n=\${u%.service}
      if [ "$n" = cron ]; then printf 'Id=cron.service\\nDescription=cron.service\\nLoadState=not-found\\nActiveState=inactive\\nSubState=dead\\nMainPID=0\\nActiveEnterTimestamp=\\nMemoryCurrent=[not set]\\n\\n'
      else printf 'Id=%s.service\\nDescription=The %s service\\nLoadState=loaded\\nActiveState=active\\nSubState=running\\nMainPID=42\\nActiveEnterTimestamp=Sun 2026-11-15 09:12:03 UTC\\nMemoryCurrent=1048576\\n\\n' "$n" "$n"; fi ;;
    esac; done ;;
esac
exit 0
`,
  // Runs the unit's command in the background, as systemd would.
  'systemd-run': `#!/bin/sh
echo "systemd-run $*" >> /tmp/calls
for a; do last=$a; done
( /bin/sh -c "$last" > /tmp/upgrade.log 2>&1; touch /tmp/upgrade-done ) &
exit 0
`,
  journalctl: `#!/bin/sh
case "$*" in *--after-cursor*) echo "-- cursor: s=2"; exit 0 ;; esac
cat /tmp/upgrade.log 2>/dev/null
echo "-- cursor: s=1"
`,
  apt: `#!/bin/sh
echo "Listing..."
echo "openssl/noble-updates,noble-security 3.0.13-0ubuntu3.5 amd64 [upgradable from: 3.0.13-0ubuntu3.4]"
echo "vim/noble-updates 2:9.1.0016-1ubuntu7.3 amd64 [upgradable from: 2:9.1.0016-1ubuntu7.2]"
`,
  'apt-get': `#!/bin/sh
echo "apt-get $*" >> /tmp/calls
echo "apt-get $* (stub)"
`,
  'unattended-upgrade': `#!/bin/sh
echo "unattended-upgrade $*" >> /tmp/calls
echo "Installing the security updates (stub)"
touch /var/run/reboot-required
`,
  shutdown: `#!/bin/sh
echo "shutdown $*" >> /tmp/calls
`,
};

test('Host agent: services, Ubuntu updates + reboot and the firewall through the agent', { timeout: 600_000 }, async (t) => {
  t.after(() => fs.rmSync(work, { recursive: true, force: true }));
  if (docker('info', '--format', '{{.ServerVersion}}').status !== 0) return t.skip('Docker is not running');
  if (spawnSync('go', ['version']).status !== 0) return t.skip('Go is not installed');
  if (docker('image', 'inspect', IMAGE).status !== 0) return t.skip('needs the image from agents-go.test.js');
  const arch = docker('version', '--format', '{{.Server.Arch}}').stdout.trim() === 'arm64' ? 'arm64' : 'amd64';
  fs.mkdirSync(path.join(work, 'bin'));
  execFileSync('go', ['build', '-trimpath', '-buildvcs=false', '-ldflags', '-s -w -X main.version=0.2.0', '-o', path.join(work, 'bin', 'behemoth-agent'), '.'], { cwd: path.join(R, 'agent-go'), env: { ...process.env, CGO_ENABLED: '0', GOOS: 'linux', GOARCH: arch } });
  fs.mkdirSync(path.join(work, 'stubs'));
  for (const [n, body] of Object.entries(STUBS)) fs.writeFileSync(path.join(work, 'stubs', n), body, { mode: 0o755 });

  // --- Behemoth: HTTPS on a self-signed certificate (the agent pins it) -------------
  execFileSync('openssl', ['req', '-x509', '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:prime256v1', '-nodes', '-days', '1', '-subj', '/CN=behemoth-test', '-addext', 'subjectAltName=IP:127.0.0.1,DNS:host.docker.internal', '-keyout', path.join(work, 'tls.key'), '-out', path.join(work, 'tls.crt')], { stdio: 'ignore' });
  const certPem = fs.readFileSync(path.join(work, 'tls.crt'), 'utf8');
  const { spkiPin } = require(`${R}/agent/lib/http`);
  const pin = spkiPin(new crypto.X509Certificate(certPem).raw);

  const config = require(`${R}/server/src/config/env`);
  assert.equal(config.container, true);
  const db = require(`${R}/server/src/config/db`);
  await db.connect();
  const dbo = db.getClient().db();
  t.after(() => db.getClient().close());
  await dbo.dropDatabase();

  const express = require(`${R}/server/node_modules/express`);
  const app = express();
  app.use('/api/agent', require(`${R}/server/src/routes/agentApi`).api);
  const srv = https.createServer({ key: fs.readFileSync(path.join(work, 'tls.key')), cert: certPem }, app);
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  t.after(await alsoOnDockerBridge(srv)); // Linux: the agent container reaches it via the Docker bridge
  t.after(() => new Promise((r) => (srv.closeAllConnections(), srv.close(r))));
  const URL_ = `https://host.docker.internal:${srv.address().port}`;

  const agents = require(`${R}/server/src/agents`);
  const host = require(`${R}/server/src/agents/host`);
  const totp = require(`${R}/server/src/utils/totp`);

  // --- The "Docker host": the agent as root, stubs first on its PATH ----------------
  const run = docker(
    'run', '-d', '--rm', '--name', NAME, '--cap-add', 'NET_ADMIN', '--add-host', 'host.docker.internal:host-gateway', '-e', 'BEHEMOTH_AGENT_SUPERVISED=1',
    '-v', `${work}:/in:ro`, IMAGE, 'sh', '-c',
    'mkdir -p /opt/behemoth-agent && cp /in/bin/behemoth-agent /opt/behemoth-agent/ && cp /in/stubs/* /usr/local/sbin/ && : > /tmp/calls'
      + ' && while [ ! -f /etc/behemoth-agent/agent.json ]; do sleep 0.5; done'
      + ' && while true; do /opt/behemoth-agent/behemoth-agent run; sleep 1; done',
  );
  assert.equal(run.status, 0, run.stderr);
  t.after(() => docker('rm', '-f', NAME));
  const logs = () => docker('logs', NAME).stdout + docker('logs', NAME).stderr;
  const calls = () => docker('exec', NAME, 'cat', '/tmp/calls').stdout;

  const token = crypto.randomBytes(24).toString('base64url');
  await dbo.collection('agentTokens').insertOne({ _id: crypto.createHash('sha256').update(token).digest('hex'), createdBy: 'alice', createdAt: new Date(), expiresAt: new Date(Date.now() + 600_000), name: 'Docker host' });
  const en = await dockerAsync('exec', NAME, '/opt/behemoth-agent/behemoth-agent', 'enroll', '--url', URL_, '--token', token, '--pin', pin, '--no-host-logs');
  assert.equal(en.status, 0, `${en.stdout}\n${en.stderr}`);
  const agentId = String((await dbo.collection('agents').findOne({ name: 'Docker host' }))._id);
  for (let i = 0; i < 120 && !(await agents.get(agentId))?.online; i += 1) await sleep(250);
  assert.ok((await agents.get(agentId))?.online, `the agent came online\n${logs()}`);
  const secret = docker('exec', NAME, 'cat', '/etc/behemoth-agent/totp').stdout.trim();
  const code = () => totp.codeAt(secret, totp.stepAt());
  // Each code works once: wait for the next 30-second step between code-gated actions.
  const nextStep = () => sleep(31_000 - (Date.now() % 30_000));

  // --- Not the host yet: the host commands don't exist ------------------------------
  const notYet = await agents.send(agentId, 'host.services', { units: ['nginx'] }, { by: 'alice' }).catch((e) => e);
  assert.equal(notYet.code, 'NOT_HOST', notYet.message);
  assert.equal(await host.active(), null);
  const services = require(`${R}/server/src/services/services`);
  const before = await services.list();
  assert.equal(before.systemd.available, false);
  assert.match(before.systemd.reason, /host agent/);

  // --- Make it Behemoth's host (the agent's own code) -------------------------------
  await assert.rejects(host.set(agentId, '000000', 'alice'), (e) => e.code === 'BAD_CODE');
  await host.set(agentId, code(), 'alice');
  for (let i = 0; i < 120 && !(await host.active()); i += 1) await sleep(250); // the next poll reports the entry
  const h = await host.active();
  assert.ok(h?.approved, 'approved on the agent, fingerprint = Behemoth\'s');
  assert.equal(h.agentId, agentId);
  const apps = require(`${R}/server/src/services/apps`);
  assert.equal(apps.catalog({ hostAgent: true }).find((a) => a.id === 'services').unavailable, null, 'Services is offered again');
  assert.ok(apps.catalog({ hostAgent: true }).find((a) => a.id === 'deploy').unavailable, 'Deploy still needs the ops helper');

  // --- Services on the host ---------------------------------------------------------
  const list = await services.list();
  assert.equal(list.viaAgent, true);
  assert.equal(list.systemd.available, true, JSON.stringify(list.systemd));
  assert.equal(list.systemd.host, 'Docker host');
  const nginx = list.systemd.units.find((u) => u.name === 'nginx');
  assert.equal(nginx.active, 'active');
  assert.equal(nginx.memory, 1048576);
  assert.equal(nginx.startedAt, Date.parse('2026-11-15T09:12:03Z'));
  assert.equal(nginx.canStop, false, 'nginx is never stopped');
  assert.equal(list.systemd.units.find((u) => u.name === 'cron').installed, false);
  const req = (body) => ({ body, session: { user: { username: 'alice' } }, ip: '127.0.0.1', originalUrl: '/api/system/services', method: 'POST', get: () => 'test' });
  await assert.rejects(services.action('systemd', 'nginx', 'stop', req({ code: '123456' })), /cut off Behemoth/, 'refused before the code');
  await assert.rejects(services.action('systemd', 'mysql', 'restart', req({ code: '123456' })), /isn't one of Behemoth's services/);
  await assert.rejects(services.action('systemd', 'ssh', 'restart', req({ code: '000000' })), (e) => e.code === 'BAD_CODE');
  const evil = await agents.send(agentId, 'host.service', { unit: 'behemoth-agent', action: 'restart', code: '123456' }, { by: 'alice' }).catch((e) => e);
  assert.match(evil.message, /doesn't restart itself/);
  const odd = await agents.send(agentId, 'host.services', { units: ['nginx; rm -rf /'] }, { by: 'alice' }).catch((e) => e);
  assert.match(odd.message, /isn't a service name/);
  await nextStep();
  assert.deepEqual(await services.action('systemd', 'ssh', 'restart', req({ code: code() })), { ok: true });
  assert.match(calls(), /systemctl restart ssh\.service/);

  // --- Updates: Ubuntu on the host + a reboot when it needs one ---------------------
  const updates = require(`${R}/server/src/updates`);
  const ov = await updates.overview();
  assert.equal(ov.mode, 'host');
  assert.equal(ov.apt.host, 'Docker host');
  assert.equal(ov.apt.packages.length, 2, JSON.stringify(ov.apt));
  assert.equal(ov.apt.security, 1);
  await assert.rejects(updates.runUpdate({ apt: 'security', node: true, code: '1' }, 'alice'), /comes with Behemoth's image/);
  await nextStep();
  const started = await updates.runUpdate({ apt: 'security', reboot: { minutes: 5, always: false }, code: code() }, 'alice');
  let r;
  for (let i = 0; i < 80; i += 1) {
    r = await updates.getRun(started.run.id);
    if (r.status !== 'running') break;
    await sleep(500);
  }
  assert.equal(r.status, 'success', `${JSON.stringify(r)}\n${logs()}`);
  assert.ok(r.log.some((l) => /security updates \(stub\)/.test(l)), r.log.join('\n'));
  assert.ok(r.log.includes('— reboot in 5 minutes'), 'the packages asked for a reboot → it was planned');
  const c = calls();
  assert.match(c, /systemd-run --unit behemoth-agent-deploy-\d+\.service/);
  assert.match(c, /apt-get update/);
  assert.match(c, /unattended-upgrade -v/);
  assert.match(c, /shutdown -r \+5 Behemoth: reboot after updates/);
  const rec = await dbo.collection('opsRuns').findOne({ kind: 'update' });
  assert.equal(rec.agentId, agentId);
  assert.deepEqual(rec.plan.apt, 'security');

  // --- The firewall: the host is a network target -----------------------------------
  const firewalls = require(`${R}/server/src/soc/firewalls`);
  const targets = await firewalls.networkTargets();
  const ht = targets.find((x) => x.key === `agent:${agentId}`);
  assert.ok(ht, JSON.stringify(targets.map((x) => x.key)));
  assert.match(ht.label, /Behemoth's host/);
  assert.equal(targets.some((x) => x.key === 'ufw'), false, 'no local UFW from inside a container');
  assert.equal((await ht.block('203.0.113.77', 1, 'test')).ok, true);
  assert.match(docker('exec', NAME, 'nft', 'list', 'ruleset').stdout, /203\.0\.113\.77/);
  assert.equal((await ht.unblock('203.0.113.77')).ok, true);
  assert.doesNotMatch(docker('exec', NAME, 'nft', 'list', 'ruleset').stdout, /203\.0\.113\.77/);

  // --- Stop using it: the entry leaves the agent -------------------------------------
  await nextStep();
  await host.clear(code(), 'alice');
  assert.equal(await host.get(), null);
  const after = await agents.send(agentId, 'host.services', { units: ['nginx'] }, { by: 'alice' }).catch((e) => e);
  assert.equal(after.code, 'NOT_HOST', 'the agent no longer does host work');
});
