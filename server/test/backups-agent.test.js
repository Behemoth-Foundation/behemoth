/**
 * =============================================================================
 * test/backups-agent.test.js — Backups that run ON an agent's server (Phase 18b)
 * =============================================================================
 * The Linux build of agent-go/ runs as root in a throwaway container; the
 * agent installs the REAL pinned restic + rclone itself (downloaded from
 * their projects, SHA-256 checked) and runs a real backup job there:
 *   - a job for a site on that server (+ a folder) → runs THERE
 *   - not approved → refused; approved with the agent's code (its
 *     fingerprint = Behemoth's)
 *   - backup → a snapshot in a folder repository on that server (created
 *     by the agent), the run's lines + result streamed back
 *   - the agent's own folders (its key, its code secret) are NOT in it
 *   - test restore (the monthly proof) · snapshots · a restore (agent code)
 *   - removing the job takes its approved copy off the agent (agent code)
 * The container has no systemd: a stand-in systemd-run / systemctl /
 * journalctl run the agent's runner (this binary, `backup-runner`) and hand
 * its output to the agent's normal log follower — the runner, restic and
 * the destination are real.
 * Needs Docker + Go + internet (GitHub, downloads.rclone.org) and the
 * throwaway MongoDB. Skipped without Docker / Go.
 * =============================================================================
 */

const BASE = process.env.TEST_MONGODB_URI || 'mongodb://127.0.0.1:27099';
process.env.BEHEMOTH_MONGODB_URI = `${BASE}/bhm_test_backups_agent`;
process.env.NODE_ENV = 'development';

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
const IMAGE = 'behemoth-test-dockercli:26'; // node:26-trixie-slim + ca-certificates (the agent checks TLS) — = docker-helper.test.js's CLI image
const NAME = `bhm-test-backups-agent-${process.pid}`;
const work = fs.mkdtempSync(path.join(os.tmpdir(), 'bhm-backups-agent-'));
const docker = (...args) => spawnSync('docker', args, { encoding: 'utf8', timeout: 600_000 });
const dockerAsync = (...args) =>
  new Promise((resolve) => {
    require('node:child_process').execFile('docker', args, { encoding: 'utf8', timeout: 120_000 }, (err, stdout, stderr) => resolve({ status: err ? err.code || 1 : 0, stdout, stderr }));
  });

// Stand-ins for systemd: run the unit's command in the background, its output to a file.
const STUBS = {
  'systemd-run': `#!/bin/sh
echo "systemd-run $*" >> /tmp/calls
unit=""
while [ $# -gt 0 ]; do
  case "$1" in
    --unit) unit="$2"; shift 2 ;;
    --setenv=*) export "\${1#--setenv=}"; shift ;;
    --) shift; break ;;
    *) shift ;;
  esac
done
rm -f "/tmp/$unit.done" "/tmp/$unit.code"
( "$@" > "/tmp/$unit.log" 2>&1; echo $? > "/tmp/$unit.code"; touch "/tmp/$unit.done" ) &
exit 0
`,
  systemctl: `#!/bin/sh
echo "systemctl $*" >> /tmp/calls
case "$1" in
  show)
    u="$2"
    if [ -f "/tmp/$u.done" ]; then
      c=$(cat "/tmp/$u.code"); echo ActiveState=inactive
      if [ "$c" = 0 ]; then echo Result=success; else echo Result=exit-code; fi
      echo ExecMainStatus=$c
    else echo ActiveState=active; echo Result=success; echo ExecMainStatus=0; fi ;;
esac
exit 0
`,
  // -u <unit> … [--after-cursor=N]: the lines after line N, then a cursor.
  journalctl: `#!/bin/sh
u=""; after=0
while [ $# -gt 0 ]; do
  case "$1" in
    -u) u="$2"; shift 2 ;;
    --after-cursor=*) after="\${1#--after-cursor=}"; shift ;;
    *) shift ;;
  esac
done
f="/tmp/$u.log"; [ -f "$f" ] || { echo "-- cursor: $after"; exit 0; }
n=$(wc -l < "$f")
tail -n +$((after + 1)) "$f" | head -n $((n - after))
echo "-- cursor: $n"
`,
};

test('Backups on an agent: tools, approve, backup, test, restore, remove', { timeout: 900_000 }, async (t) => {
  t.after(() => fs.rmSync(work, { recursive: true, force: true }));
  if (docker('info', '--format', '{{.ServerVersion}}').status !== 0) return t.skip('Docker is not running');
  if (spawnSync('go', ['version']).status !== 0) return t.skip('Go is not installed');
  if (docker('image', 'inspect', IMAGE).status !== 0) {
    // The same image docker-helper.test.js builds (whichever test runs first makes it).
    const b = spawnSync('docker', ['build', '-t', IMAGE, '-'], { input: 'FROM docker:29-cli AS d\nFROM node:26-trixie-slim\nCOPY --from=d /usr/local/bin/docker /usr/bin/docker\nCOPY --from=d /usr/local/libexec/docker/cli-plugins /usr/libexec/docker/cli-plugins\nRUN apt-get update && apt-get install -y --no-install-recommends curl ca-certificates && rm -rf /var/lib/apt/lists/*\n', encoding: 'utf8', timeout: 900_000 });
    if (b.status !== 0) return t.skip(`couldn't build the test image: ${b.stderr.slice(-300)}`);
  }
  const arch = docker('version', '--format', '{{.Server.Arch}}').stdout.trim() === 'arm64' ? 'arm64' : 'amd64';
  fs.mkdirSync(path.join(work, 'bin'));
  fs.mkdirSync(path.join(work, 'stubs'));
  execFileSync('go', ['build', '-trimpath', '-buildvcs=false', '-ldflags', '-s -w -X main.version=0.2.0', '-o', path.join(work, 'bin', 'behemoth-agent'), '.'], { cwd: path.join(R, 'agent-go'), env: { ...process.env, CGO_ENABLED: '0', GOOS: 'linux', GOARCH: arch } });
  for (const [n, body] of Object.entries(STUBS)) fs.writeFileSync(path.join(work, 'stubs', n), body, { mode: 0o755 });

  // --- Behemoth --------------------------------------------------------------------------
  execFileSync('openssl', ['req', '-x509', '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:prime256v1', '-nodes', '-days', '1', '-subj', '/CN=behemoth-test', '-addext', 'subjectAltName=IP:127.0.0.1,DNS:host.docker.internal', '-keyout', path.join(work, 'tls.key'), '-out', path.join(work, 'tls.crt')], { stdio: 'ignore' });
  const certPem = fs.readFileSync(path.join(work, 'tls.crt'), 'utf8');
  const { spkiPin } = require(`${R}/agent/lib/http`);
  const pin = spkiPin(new crypto.X509Certificate(certPem).raw);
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
  const agents = require(`${R}/server/src/agents`);
  const backups = require(`${R}/server/src/backups`);
  const secretBox = require(`${R}/server/src/utils/secretBox`);
  const totp = require(`${R}/server/src/utils/totp`);

  // --- The agent's server: a site folder, a folder, the stand-ins ---------------------
  const run = docker(
    'run', '-d', '--rm', '--name', NAME, '--add-host', 'host.docker.internal:host-gateway', '-e', 'BEHEMOTH_AGENT_SUPERVISED=1', '-v', `${work}:/in:ro`, IMAGE, 'sh', '-c',
    'mkdir -p /opt/behemoth-agent /srv/shop/public /srv/extra && cp /in/bin/behemoth-agent /opt/behemoth-agent/ && cp /in/stubs/* /usr/local/sbin/ && : > /tmp/calls'
      + ' && echo "<h1>shop</h1>" > /srv/shop/public/index.html && echo "SECRET=shop-secret" > /srv/shop/.env && echo extra > /srv/extra/notes.txt'
      + ' && while [ ! -f /etc/behemoth-agent/agent.json ]; do sleep 0.5; done'
      + ' && while true; do /opt/behemoth-agent/behemoth-agent run; sleep 1; done',
  );
  assert.equal(run.status, 0, run.stderr);
  t.after(() => docker('rm', '-f', NAME));
  const logs = () => docker('logs', NAME).stdout + docker('logs', NAME).stderr;
  const sh = (cmd) => docker('exec', NAME, 'sh', '-c', cmd);

  const token = crypto.randomBytes(24).toString('base64url');
  await dbo.collection('agentTokens').insertOne({ _id: crypto.createHash('sha256').update(token).digest('hex'), createdBy: 'alice', createdAt: new Date(), expiresAt: new Date(Date.now() + 600_000), name: 'Shop server' });
  const en = await dockerAsync('exec', NAME, '/opt/behemoth-agent/behemoth-agent', 'enroll', '--url', `https://host.docker.internal:${srv.address().port}`, '--token', token, '--pin', pin, '--no-host-logs');
  assert.equal(en.status, 0, `${en.stdout}\n${en.stderr}`);
  const agentId = String((await dbo.collection('agents').findOne({ name: 'Shop server' }))._id);
  for (let i = 0; i < 120 && !(await agents.get(agentId))?.online; i += 1) await sleep(250);
  assert.ok((await agents.get(agentId))?.online, `the agent came online\n${logs()}`);
  const secret = sh('cat /etc/behemoth-agent/totp').stdout.trim();
  const code = () => totp.codeAt(secret, totp.stepAt());
  const nextStep = () => sleep(31_000 - (Date.now() % 30_000));

  // --- The pinned tools, installed by the agent (real downloads, SHA-256 checked) -------
  assert.equal((await agents.send(agentId, 'backup.status', {}, { by: 'alice' })).restic, false);
  await assert.rejects(backups.installTools('000000', 'alice', agentId), (e) => e.code === 'BAD_CODE');
  const tools = await backups.installTools(code(), 'alice', agentId);
  assert.deepEqual(tools.installed, { restic: '0.19.1', rclone: '1.75.2' });
  assert.match(sh('/usr/local/lib/behemoth/bin/restic version').stdout, /restic 0\.19\.1/);

  // --- A destination (a folder on THAT server) + a site there + the job ----------------
  const dest = await dbo.collection('backupDestinations').insertOne({ name: 'Disk on the shop server', type: 'local', config: { plain: { path: '/srv/bk-repo' }, sealed: {} }, key: secretBox.seal('ABCDE-FGHJK-LMNPQ-RSTUV-WXYZ2-34567'), createdBy: 'alice', createdAt: new Date() });
  const site = await dbo.collection('sites').insertOne({ name: 'Shop', slug: 'shop', location: 'agent', agentId, root: '/srv/shop', envFile: '/srv/shop/.env', logs: [], process: { kind: 'none' } });
  const localSite = await dbo.collection('sites').insertOne({ name: 'Here', slug: 'here', location: 'local', root: '/srv/here', logs: [], process: { kind: 'none' } });
  await assert.rejects(backups.createJob({ name: 'Mixed', destinationId: String(dest.insertedId), sources: [{ kind: 'site', siteId: String(site.insertedId) }, { kind: 'site', siteId: String(localSite.insertedId) }] }, 'alice'), /ONE server/);
  await assert.rejects(backups.createJob({ name: 'With Behemoth', destinationId: String(dest.insertedId), sources: [{ kind: 'behemoth' }, { kind: 'site', siteId: String(site.insertedId) }] }, 'alice'), /on this server/);
  // /etc as a folder: the agent's own folder inside it must NOT end up in the backup.
  const { job } = await backups.createJob({ name: 'Shop nightly', destinationId: String(dest.insertedId), sources: [{ kind: 'site', siteId: String(site.insertedId), files: true, env: true }, { kind: 'path', path: '/srv/extra' }, { kind: 'path', path: '/etc' }], schedule: { every: 'off' } }, 'alice');
  assert.equal(job.agentId, agentId, 'it runs on the agent');
  let ov = await backups.overview();
  assert.equal(ov.jobs[0].approval, 'not_approved');
  assert.equal(ov.agentServers[agentId].tools.restic, true);

  // Not approved → the agent refuses to run it.
  await assert.rejects(backups.startRun(job.id, 'backup', { by: 'alice' }), (e) => e.code === 'NOT_APPROVED');
  await nextStep();
  await backups.approve(job.id, code(), 'alice');
  ov = await backups.overview();
  assert.equal(ov.jobs[0].approval, 'approved', "the agent's fingerprint = Behemoth's");

  // --- Back up (on that server) --------------------------------------------------------
  const waitRun = async (id) => {
    let r;
    for (let i = 0; i < 240; i += 1) {
      r = await dbo.collection('backupRuns').findOne({ _id: id });
      if (r.status !== 'running') return r;
      await sleep(500);
    }
    return r;
  };
  const started = await backups.startRun(job.id, 'backup', { by: 'alice' });
  const done = await waitRun(started._id);
  assert.equal(done.status, 'success', `${JSON.stringify(done)}\n${sh('cat /tmp/behemoth-agent-deploy-*.log').stdout}\n${logs()}`);
  assert.match(done.result.snapshot, /^[0-9a-f]{8}$/);
  assert.ok(done.lines.some((l) => /creating it/.test(l)), 'the agent made the repository on its server');
  assert.ok(sh('test -f /srv/bk-repo/config && echo yes').stdout.includes('yes'), 'the repository is on THAT server');
  const jobDoc = await dbo.collection('backupJobs').findOne({ _id: done.jobId ? new (require('mongodb').ObjectId)(done.jobId) : null });
  assert.equal(jobDoc.lastRun.ok, true);

  // What's in the snapshot: the site, its .env, the folder — and NOT the agent's own secrets.
  const env = 'RESTIC_REPOSITORY=/srv/bk-repo RESTIC_PASSWORD=ABCDE-FGHJK-LMNPQ-RSTUV-WXYZ2-34567';
  const ls = sh(`${env} /usr/local/lib/behemoth/bin/restic ls latest`).stdout;
  assert.match(ls, /\/srv\/shop\/public\/index\.html/);
  assert.match(ls, /\/srv\/extra\/notes\.txt/);
  assert.match(ls, /files\/shop\.env/, 'the .env copied into the staging folder');
  assert.match(ls, /\/etc\/hostname/, '/etc was backed up …');
  assert.doesNotMatch(ls, /\/etc\/behemoth-agent/, "… but never the agent's own folder (its key + code secret)");

  // --- Snapshots + the monthly proof ------------------------------------------------------
  const snaps = await backups.snapshots(job.id);
  assert.equal(snaps.snapshots.length, 1);
  assert.equal(snaps.snapshots[0].id, done.result.snapshot);
  // (a test restore also started by itself after the first good backup — wait for it)
  let tr = await dbo.collection('backupRuns').findOne({ jobId: job.id, op: 'test' });
  if (!tr) tr = await backups.startRun(job.id, 'test', { by: 'alice' });
  tr = await waitRun(tr._id);
  assert.equal(tr.status, 'success', JSON.stringify(tr));
  assert.ok(tr.result.files > 0);

  // --- Restore (the agent's code) to a new folder ---------------------------------------
  await assert.rejects(backups.restore(job.id, { snapshot: done.result.snapshot, files: 'new' }, 'alice'), (e) => e.code === 'BAD_CODE');
  await nextStep();
  const rs = await backups.restore(job.id, { snapshot: done.result.snapshot, files: 'new', code: code() }, 'alice');
  const rdone = await waitRun(rs.run._id);
  assert.equal(rdone.status, 'success', JSON.stringify(rdone));
  assert.match(rdone.result.target, /^\/var\/lib\/behemoth-backup\/restores\//);
  assert.equal(sh(`cat ${rdone.result.target}/srv/shop/public/index.html`).stdout.trim(), '<h1>shop</h1>');

  // --- Remove: its approved copy (with the destination's secrets) leaves the agent -------
  await assert.rejects(backups.removeJob(job.id, undefined, 'alice'), (e) => e.code === 'NEEDS_CODE');
  await nextStep();
  await backups.removeJob(job.id, code(), 'alice');
  assert.equal(sh(`test -f /etc/behemoth-agent/allow.d/${job.id}.json && echo still || echo gone`).stdout.trim(), 'gone');
});
