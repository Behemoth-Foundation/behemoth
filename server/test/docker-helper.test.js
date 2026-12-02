/**
 * =============================================================================
 * test/docker-helper.test.js — Vessels' root Docker helper (Phase 18)
 * =============================================================================
 * 1. rules.js: unknown settings refused; privileged / host network / PID /
 *    capabilities / devices / host-folder mounts / public ports are RISKY
 *    (server code); /, /etc, the Docker socket… are never mounted at all.
 * 2. The helper as ROOT in a throwaway container with the real Docker socket
 *    and a stand-in ops helper (it accepts one code, once): list, create +
 *    start, inspect WITHOUT env values, logs, stats, exec only with the code
 *    (and a used code is refused), a risky container refused without the
 *    code, never-mounts refused even with it, stop + remove.
 * Needs Docker for part 2 (skipped without it).
 * =============================================================================
 */

const { test } = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const R = path.join(__dirname, '..', '..');
const rules = require(`${R}/docker-helper/rules.js`);
const IMAGE = 'behemoth-test-hosting:26'; // already here (hosting.test.js) — no pull needed
const NAME = `bhm-test-dockerhelper-${process.pid}`;
const docker = (...args) => spawnSync('docker', args, { encoding: 'utf8', timeout: 300_000 });

test('Docker helper rules', () => {
  const ok = rules.checkCreate({ image: 'nginx:1.27', name: 'web', env: ['A=1'], ports: [{ host: 8080, container: 80 }], volumes: [{ source: 'webdata', target: '/data' }], restart: 'always' });
  assert.deepEqual(ok.risky, []);
  assert.deepEqual(ok.create.HostConfig.PortBindings, { '80/tcp': [{ HostIp: '127.0.0.1', HostPort: '8080' }] }, 'ports bind to 127.0.0.1 unless asked');
  assert.equal(ok.create.Labels['org.behemoth.created-by'], 'vessels');
  const risky = (spec, re) => assert.match(rules.checkCreate({ image: 'nginx', ...spec }).risky.join(' | '), re);
  risky({ privileged: true }, /privileged/);
  risky({ network: 'host' }, /host's network/);
  risky({ pid: 'host' }, /processes/);
  risky({ capAdd: ['NET_ADMIN'] }, /capabilities/);
  risky({ devices: ['/dev/fuse'] }, /devices/);
  risky({ volumes: [{ source: '/srv/data', target: '/data' }] }, /host folder \/srv\/data/);
  risky({ ports: [{ host: 80, container: 80, ip: '0.0.0.0' }] }, /outside world/);
  const refused = (spec, re) => assert.throws(() => rules.checkCreate({ image: 'nginx', ...spec }), re);
  refused({ HostConfig: { Privileged: true } }, /Unknown setting "HostConfig"/);
  refused({ volumes: [{ source: '/', target: '/host' }] }, /never mounted/);
  refused({ volumes: [{ source: '/etc/nginx', target: '/x' }] }, /never mounted/);
  refused({ volumes: [{ source: '/var/run/docker.sock', target: '/var/run/docker.sock' }] }, /never mounted/);
  refused({ volumes: [{ source: '/var', target: '/x' }] }, /never mounted/, 'a parent of a never-mount is refused too');
  refused({ volumes: [{ source: '/srv/../etc', target: '/x' }] }, /absolute path/);
  refused({ image: 'nginx; rm -rf /' }, /Image/);
  refused({ env: ['NO_EQUALS'] }, /KEY=value/);
  assert.throws(() => rules.ref('../x'), /Bad/);
  assert.deepEqual(rules.cleanExec('ls  -la /'), ['ls', '-la', '/']);
});

test('Docker helper: as root against the real Docker', { timeout: 300_000 }, async (t) => {
  if (docker('info', '--format', '{{.ServerVersion}}').status !== 0) return t.skip('Docker is not running');
  if (docker('image', 'inspect', IMAGE).status !== 0) return t.skip('needs the image from hosting.test.js');
  // A stand-in ops helper: /verify accepts 246810 exactly once.
  const fakeOps = "require('http').createServer((q,s)=>{let b='';q.on('data',d=>b+=d);q.on('end',()=>{const c=JSON.parse(b||'{}').code;if(q.url==='/verify'&&c==='246810'&&!global.used){global.used=1;s.end('{}')}else{s.writeHead(403).end(JSON.stringify({error:'Wrong or already-used server code.'}))}})}).listen('/run/ops.sock')";
  const run = docker(
    'run', '-d', '--rm', '--name', NAME, '-v', '/var/run/docker.sock:/var/run/docker.sock', '-v', `${R}/docker-helper:/h:ro`,
    '-e', 'DOCKER_HELPER_SOCKET=/run/dh.sock', '-e', 'OPS_SOCKET=/run/ops.sock', '-e', 'DOCKER_HELPER_GID=0', IMAGE,
    'sh', '-c', `node -e "${fakeOps}" & node /h/helper.js`,
  );
  assert.equal(run.status, 0, run.stderr);
  const made = [];
  t.after(() => {
    for (const c of made) docker('rm', '-f', c);
    docker('rm', '-f', NAME);
  });
  await new Promise((r) => setTimeout(r, 1500));
  const call = (method, p, body) => {
    const r = docker('exec', NAME, 'curl', '-s', '--unix-socket', '/run/dh.sock', '-X', method, '-H', 'Content-Type: application/json', '-H', 'X-Behemoth-User: alice', ...(body ? ['-d', JSON.stringify(body)] : []), `http://h${p}`);
    try {
      return JSON.parse(r.stdout);
    } catch {
      return { raw: r.stdout, err: r.stderr };
    }
  };
  assert.equal(call('GET', '/status').ok, true, 'reaches Docker');
  const cname = `bhm-vessel-${process.pid}`;
  made.push(cname);
  const c = call('POST', '/containers', { spec: { image: IMAGE, name: cname, env: ['DB_PASSWORD=hunter2', 'MODE=test'], cmd: ['sh', '-c', 'echo hello-from-vessel; sleep 600'], volumes: [{ source: `bhm-test-vol-${process.pid}`, target: '/data' }] } });
  assert.ok(c.id, JSON.stringify(c));
  made.push(`bhm-test-vol-${process.pid}`);
  const list = call('GET', '/containers').containers;
  assert.ok(list.some((x) => x.name === cname && x.state === 'running' && x.vessels));
  const ins = call('GET', `/containers/${cname}`);
  assert.deepEqual(ins.envNames.filter((e) => ['DB_PASSWORD', 'MODE'].includes(e)).sort(), ['DB_PASSWORD', 'MODE']);
  assert.ok(!JSON.stringify(ins).includes('hunter2'), 'env VALUES never leave the helper');
  await new Promise((r) => setTimeout(r, 500));
  assert.ok(call('GET', `/containers/${cname}/logs?tail=10`).lines.some((l) => l.includes('hello-from-vessel')));
  assert.equal(typeof call('GET', `/containers/${cname}/stats`).memUsed, 'number');
  // exec: the code, once.
  assert.equal(call('POST', `/containers/${cname}/exec`, { cmd: 'echo hi' }).code, 'BAD_CODE');
  const ex = call('POST', `/containers/${cname}/exec`, { cmd: ['sh', '-c', 'echo $MODE'], code: '246810' });
  assert.equal(ex.exitCode, 0, JSON.stringify(ex));
  assert.equal(ex.output.trim(), 'test');
  assert.equal(call('POST', `/containers/${cname}/exec`, { cmd: 'echo again', code: '246810' }).code, 'BAD_CODE', 'a used code is refused');
  // Risky without the code → refused (nothing made); a never-mount → refused outright.
  const risky = call('POST', '/containers', { spec: { image: IMAGE, name: `${cname}-priv`, privileged: true, cmd: ['true'] } });
  assert.equal(risky.code, 'NEEDS_CODE');
  assert.match(risky.risky.join(), /privileged/);
  assert.match(call('POST', '/containers', { spec: { image: IMAGE, volumes: [{ source: '/etc', target: '/host-etc' }] }, code: '246810' }).error, /never mounted/);
  assert.ok(!call('GET', '/containers').containers.some((x) => x.name === `${cname}-priv`), 'nothing was created');
  assert.match(call('POST', '/containers', { spec: { image: IMAGE, HostConfig: {} } }).error, /Unknown setting/);
  // Stop, remove.
  assert.equal(call('POST', `/containers/${cname}/stop`).ok, true);
  assert.equal(call('DELETE', `/containers/${cname}`).ok, true);
  assert.ok(!call('GET', '/containers').containers.some((x) => x.name === cname));
  docker('volume', 'rm', '-f', `bhm-test-vol-${process.pid}`);
  assert.ok(Array.isArray(call('GET', '/images').images));
  assert.ok(Array.isArray(call('GET', '/networks').networks));
});

test('Docker helper: compose stacks (risk check every up, code, never-mounts)', { timeout: 600_000 }, async (t) => {
  if (docker('info', '--format', '{{.ServerVersion}}').status !== 0) return t.skip('Docker is not running');
  const CLI = 'behemoth-test-dockercli:26';
  if (docker('image', 'inspect', CLI).status !== 0) {
    const b = spawnSync('docker', ['build', '-t', CLI, '-'], { input: 'FROM docker:29-cli AS d\nFROM node:26-trixie-slim\nCOPY --from=d /usr/local/bin/docker /usr/bin/docker\nCOPY --from=d /usr/local/libexec/docker/cli-plugins /usr/libexec/docker/cli-plugins\nRUN apt-get update && apt-get install -y --no-install-recommends curl ca-certificates && rm -rf /var/lib/apt/lists/*\n', encoding: 'utf8', timeout: 600_000 });
    if (b.status !== 0) return t.skip(`couldn't build ${CLI}: ${b.stderr.slice(-200)}`);
  }
  if (docker('image', 'inspect', IMAGE).status !== 0) return t.skip('needs the image from hosting.test.js');
  const HN = `${NAME}-compose`;
  const fakeOps = "require('http').createServer((q,s)=>{let b='';q.on('data',d=>b+=d);q.on('end',()=>{const c=JSON.parse(b||'{}').code;if(q.url==='/verify'&&c==='135790'&&!global.used){global.used=1;s.end('{}')}else{s.writeHead(403).end(JSON.stringify({error:'Wrong or already-used server code.'}))}})}).listen('/run/ops.sock')";
  const run = docker('run', '-d', '--rm', '--name', HN, '-v', '/var/run/docker.sock:/var/run/docker.sock', '-v', `${R}/docker-helper:/h:ro`, '-e', 'DOCKER_HELPER_SOCKET=/run/dh.sock', '-e', 'OPS_SOCKET=/run/ops.sock', '-e', 'DOCKER_HELPER_GID=0', CLI, 'sh', '-c', `node -e "${fakeOps}" & node /h/helper.js`);
  assert.equal(run.status, 0, run.stderr);
  const project = `site-shop${process.pid}`;
  t.after(() => {
    docker('exec', HN, 'sh', '-c', `cd /srv/shop${process.pid} && docker compose -p ${project} down -v`);
    docker('rm', '-f', HN);
  });
  await new Promise((r) => setTimeout(r, 1500));
  const call = (method, p, body) => {
    const r = docker('exec', HN, 'curl', '-s', '--unix-socket', '/run/dh.sock', '-X', method, '-H', 'Content-Type: application/json', ...(body ? ['-d', JSON.stringify(body)] : []), `http://h${p}`);
    try {
      return JSON.parse(r.stdout);
    } catch {
      return { raw: r.stdout };
    }
  };
  const dir = `/srv/shop${process.pid}`;
  const write = (yaml) => docker('exec', HN, 'sh', '-c', `mkdir -p ${dir} && cat > ${dir}/compose.yaml <<'Y'\n${yaml}\nY`);
  write(`services:\n  web:\n    image: ${IMAGE}\n    command: ["sh", "-c", "echo stack-web-up; sleep 600"]\n    volumes: [data:/data]\n    ports: ["127.0.0.1:18089:80"]\nvolumes:\n  data: {}`);
  const st = call('GET', `/compose?dir=${encodeURIComponent(dir)}`);
  assert.equal(st.project, project, JSON.stringify(st));
  assert.deepEqual(st.risky, []);
  assert.deepEqual(st.services.map((x) => x.name), ['web']);
  const up = call('POST', '/compose', { dir, op: 'up' });
  assert.equal(up.ok, true, JSON.stringify(up));
  const st2 = call('GET', `/compose?dir=${encodeURIComponent(dir)}`);
  assert.equal(st2.containers[0].state, 'running', JSON.stringify(st2));
  await new Promise((r) => setTimeout(r, 500));
  assert.ok(call('GET', `/compose/logs?dir=${encodeURIComponent(dir)}&service=web&tail=20`).lines.some((l) => l.includes('stack-web-up')));
  // The file changes to something risky → "up" needs the code (checked NOW, not earlier).
  write(`services:\n  web:\n    image: ${IMAGE}\n    command: ["sleep", "600"]\n    privileged: true`);
  const r1 = call('POST', '/compose', { dir, op: 'up' });
  assert.equal(r1.code, 'NEEDS_CODE');
  assert.match(r1.risky.join(), /web: privileged/);
  assert.equal(call('POST', '/compose', { dir, op: 'restart', code: '000000' }).code, 'BAD_CODE');
  // A never-mount is refused even with the code.
  write(`services:\n  web:\n    image: ${IMAGE}\n    volumes: ["/etc:/host-etc"]`);
  assert.match(call('GET', `/compose?dir=${encodeURIComponent(dir)}`).error, /never mounted/);
  assert.match(call('POST', '/compose', { dir, op: 'up', code: '135790' }).error, /never mounted/);
  // Bad folders / ops.
  assert.match(call('GET', '/compose?dir=/etc').error, /system folder|No compose/);
  assert.match(call('GET', `/compose?dir=${encodeURIComponent('/srv/../etc')}`).error, /without/);
  assert.match(call('POST', '/compose', { dir, op: 'exec' }).error, /up, down/);
  // Down (no code needed) — gone.
  write(`services:\n  web:\n    image: ${IMAGE}\n    command: ["sleep", "600"]`);
  assert.equal(call('POST', '/compose', { dir, op: 'down' }).ok, true);
  assert.equal(call('GET', `/compose?dir=${encodeURIComponent(dir)}`).containers.length, 0);
});
