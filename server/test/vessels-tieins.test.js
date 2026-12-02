/**
 * =============================================================================
 * test/vessels-tieins.test.js — Vessels' tie-ins (Phase 18, slice 3)
 * =============================================================================
 * The Docker helper runs as THIS user (DOCKER_HELPER_ALLOW_USER=1 — on a
 * server it's root) against the real Docker, and Behemoth's own modules
 * talk to it through BEHEMOTH_DOCKER_SOCKET, exactly as they do on a server:
 *   - Sites: a `docker` process — containerState + restartSite (no compose
 *     file in the folder → `docker restart <name>`; the container really
 *     restarted)
 *   - Uptime: a CONTAINER monitor — up while it runs; down once stopped
 *     (2 failed checks); a HEALTHCHECK saying unhealthy is down too
 *   - Backups: a volume source → the folder Docker keeps it in; a made-up
 *     volume refused
 *   - Updates: /images/updates — an image built here is "not checked"
 *     (and, when the registry is reachable, a pulled image gets its digest)
 * Needs Docker + the image from hosting.test.js (skipped without them) and
 * the throwaway MongoDB (test/run.sh).
 * =============================================================================
 */

const BASE = process.env.TEST_MONGODB_URI || 'mongodb://127.0.0.1:27099';
process.env.BEHEMOTH_MONGODB_URI = `${BASE}/bhm_test_vessels`;
process.env.NODE_ENV = 'development';
// macOS caps a Unix socket path at 104 characters — keep it short.
const SOCK = `/tmp/bhmt-${process.pid}.sock`;
process.env.BEHEMOTH_DOCKER_SOCKET = SOCK;

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn, spawnSync } = require('node:child_process');

const R = path.join(__dirname, '..', '..');
const IMAGE = 'behemoth-test-hosting:26'; // built by hosting.test.js — no pull needed
const docker = (...args) => spawnSync('docker', args, { encoding: 'utf8', timeout: 120_000 });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** Where this machine's Docker listens (Docker Desktop: ~/.docker/run/docker.sock). */
function dockerSocket() {
  const h = docker('context', 'inspect', '--format', '{{.Endpoints.docker.Host}}').stdout.trim();
  return h.startsWith('unix://') ? h.slice(7) : '/var/run/docker.sock';
}

test('Vessels tie-ins: site process, container monitors, volume backups, image updates', { timeout: 240_000 }, async (t) => {
  if (docker('info', '--format', '{{.ServerVersion}}').status !== 0) return t.skip('Docker is not running');
  if (docker('image', 'inspect', IMAGE).status !== 0) return t.skip('needs the image from hosting.test.js');
  const pid = process.pid;
  const web = `bhm-tie-web-${pid}`;
  const sick = `bhm-tie-sick-${pid}`;
  const vol = `bhm-tie-vol-${pid}`;

  // --- The helper (as this user) + two containers ---------------------------------------
  const helper = spawn(process.execPath, [`${R}/docker-helper/helper.js`], {
    env: { ...process.env, DOCKER_HELPER_ALLOW_USER: '1', DOCKER_HELPER_SOCKET: SOCK, DOCKER_HELPER_GID: String(process.getgid()), DOCKER_SOCK: dockerSocket(), OPS_SOCKET: '/nonexistent' },
    stdio: 'ignore',
  });
  t.after(() => {
    helper.kill();
    docker('rm', '-f', web, sick);
    docker('volume', 'rm', '-f', vol);
    fs.rmSync(SOCK, { force: true });
  });
  assert.equal(docker('run', '-d', '--name', web, '-v', `${vol}:/data`, IMAGE, 'sleep', '600').status, 0);
  // Its HEALTHCHECK fails at once → Docker marks it "unhealthy" after one try.
  assert.equal(docker('run', '-d', '--name', sick, '--health-cmd', 'exit 1', '--health-interval', '1s', '--health-retries', '1', IMAGE, 'sleep', '600').status, 0);
  for (let i = 0; i < 40 && !fs.existsSync(SOCK); i++) await sleep(100);

  const db = require(`${R}/server/src/config/db`);
  await db.connect();
  t.after(() => db.getClient().close());
  await db.getClient().db().dropDatabase();
  const vessels = require(`${R}/server/src/services/vessels`);
  assert.equal(vessels.unavailable(), null, 'the helper is reachable');

  // --- Sites: the docker process kind ---------------------------------------------------
  const st = await vessels.containerState(web);
  assert.equal(st.running, true);
  assert.equal(st.health, null, 'no HEALTHCHECK → no health');
  const startedBefore = docker('inspect', '--format', '{{.State.StartedAt}}', web).stdout.trim();
  const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'bhm-tie-site-')); // no compose.yaml here
  t.after(() => fs.rmSync(folder, { recursive: true, force: true }));
  const r = await vessels.restartSite({ root: folder, process: { kind: 'docker', name: web } }, 'alice');
  assert.equal(r.how, 'restart');
  assert.match(r.message, /keeps the environment/, 'it says a restart keeps the old env');
  assert.notEqual(docker('inspect', '--format', '{{.State.StartedAt}}', web).stdout.trim(), startedBefore, 'the container really restarted');
  await assert.rejects(vessels.containerState(`nope-${pid}`), (e) => e.status === 404);

  // --- Uptime: container monitors -------------------------------------------------------
  const uptime = require(`${R}/server/src/uptime`);
  await assert.rejects(uptime.create({ kind: 'container', container: '../etc', name: 'bad' }, 'alice'), /Container/);
  const m = await uptime.create({ kind: 'container', container: web, name: 'Web container' }, 'alice');
  assert.equal(m.url, `docker://${web}`);
  assert.equal(m.domain, '-', 'no domain expiry check for a container');
  let now = await uptime.checkNow(m._id);
  assert.equal(now.state, 'up', JSON.stringify(now.lastCheck));
  assert.equal(now.lastCheck.status, null);
  docker('stop', '-t', '1', web);
  await uptime.checkNow(m._id);
  now = await uptime.checkNow(m._id);
  assert.equal(now.state, 'down');
  assert.match(now.lastCheck.error, /not running \(exited/);
  for (let i = 0; i < 30 && docker('inspect', '--format', '{{.State.Health.Status}}', sick).stdout.trim() !== 'unhealthy'; i++) await sleep(500);
  const ms = await uptime.create({ kind: 'container', container: sick, name: 'Sick container' }, 'alice');
  assert.match((await uptime.checkNow(ms._id)).lastCheck.error, /unhealthy/);
  // Editing it back to a web address drops the container field.
  const back = await uptime.update(ms._id, { name: 'Now a website', url: 'http://127.0.0.1:9/' }, 'alice');
  assert.equal(back.kind, 'http');
  assert.equal(back.container, undefined);
  uptime.stop?.();

  // --- Backups: a volume → its folder ---------------------------------------------------
  const backups = require(`${R}/server/src/backups`);
  assert.match(await backups.volumeDir(vol), new RegExp(`/${vol}/_data$`));
  await assert.rejects(backups.volumeDir(`made-up-${pid}`), /no Docker volume/);

  // --- Updates: images in use -----------------------------------------------------------
  const up = await vessels.helper('GET', '/images/updates', { user: 'test' });
  const row = up.images.find((x) => x.image === IMAGE);
  assert.ok(row, JSON.stringify(up));
  assert.match(row.skipped || '', /built on this server|not in a registry/, 'a local build has no registry to ask');
  assert.ok(row.containers.includes(web) && row.containers.includes(sick));
  // A PULLED image (Docker Hub): its registry is asked — newest digest (or, offline, an error).
  const HUB = 'node:26-trixie-slim'; // hosting.test.js's base image
  if (docker('image', 'inspect', HUB).status === 0) {
    const hub = `bhm-tie-hub-${pid}`;
    t.after(() => docker('rm', '-f', hub));
    assert.equal(docker('create', '--name', hub, HUB, 'true').status, 0);
    const h = (await vessels.helper('GET', '/images/updates', { user: 'test' })).images.find((x) => x.image === HUB);
    assert.ok(h.current?.startsWith('sha256:'), JSON.stringify(h));
    assert.ok(h.latest?.startsWith('sha256:') || h.error, JSON.stringify(h));
    if (h.latest) assert.equal(h.newer, h.latest !== h.current && !docker('image', 'inspect', '--format', '{{json .RepoDigests}}', HUB).stdout.includes(h.latest));
  }
});
