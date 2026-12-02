/**
 * =============================================================================
 * docker-helper/rules.js — What the Docker helper passes on (pure, testable)
 * =============================================================================
 * Membership of the `docker` group IS root (anyone who can talk to the Docker
 * socket can start a container that mounts / and edits it). So Behemoth's
 * user never gets the socket. The Docker helper (root) passes on a CHECKED
 * SUBSET of the Docker API instead, and this file is that check:
 *
 *   ref(x)             a container / image / volume / network id or name
 *   imageRef(x)        an image to pull: [registry/]name[:tag][@sha256:…]
 *   checkCreate(body)  a new container → { create (the Docker API body, built
 *                      from the allowed fields only), risky: [reasons] }
 *                      Unknown fields are REFUSED (400) — never passed on.
 *                      `risky` non-empty → the helper wants the SERVER code:
 *                        privileged · host network / PID / IPC / user namespace
 *                        · extra capabilities · devices · security options
 *                        · the host's GPUs (gpus: 'all' | 1-16 → an NVIDIA
 *                          device request — Phase 20, AI engines)
 *                        · ANY bind mount of a host folder (a named volume is
 *                          fine) — and some binds are refused outright even
 *                          with the code: /, /etc, /root, /boot, /proc, /sys,
 *                          /dev and the Docker socket itself.
 *   cleanExec(cmd)     a command to run in a container (always needs the code)
 * KEEP IDENTICAL to agent-go/docker_rules.go (Vessels on agent servers —
 * agent-go/parity_test.go runs both on the same inputs). Keys, labels and
 * compose services are handled in sorted order so both agree.
 * =============================================================================
 */

const REF_RE = /^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,127}$/;
const IMAGE_RE = /^(?:[a-z0-9.-]+(?::[0-9]{1,5})?\/)?[a-z0-9]+(?:[._-][a-z0-9]+)*(?:\/[a-z0-9]+(?:[._-][a-z0-9]+)*)*(?::[A-Za-z0-9_][A-Za-z0-9_.-]{0,127})?(?:@sha256:[a-f0-9]{64})?$/;
const ENV_RE = /^[A-Za-z_][A-Za-z0-9_]{0,127}=[^\0]{0,8192}$/;
const PORT_RE = /^([0-9]{1,5})\/(tcp|udp)$/;
const RESTART = ['no', 'always', 'unless-stopped', 'on-failure'];
// Never mounted — not even with the code (it would hand over the host).
// (+ the Behemoth agent's own folders, for Vessels on agent servers.)
const NEVER_BIND = ['/', '/etc', '/root', '/boot', '/proc', '/sys', '/dev', '/var/run/docker.sock', '/run/docker.sock', '/var/lib/docker', '/run/behemoth-ops', '/run/behemoth-docker', '/etc/behemoth', '/etc/behemoth-agent', '/var/lib/behemoth-agent', '/opt/behemoth-agent'];

const fail = (status, message) => Object.assign(new Error(message), { status });
const inside = (p, dir) => p === dir || p.startsWith(`${dir.replace(/\/$/, '')}/`);

function ref(x, what = 'id') {
  const s = String(x || '');
  if (!REF_RE.test(s)) throw fail(400, `Bad ${what}.`);
  return s;
}

function imageRef(x) {
  const s = String(x || '').trim();
  if (s.length > 300 || !IMAGE_RE.test(s)) throw fail(400, 'Image: like nginx:1.27, ghcr.io/owner/app:2.1 or name@sha256:…');
  return s;
}

/** "8080:80/tcp" | { host, container, proto, ip } → Docker's port fields. */
function cleanPorts(list) {
  const exposed = {};
  const bindings = {};
  for (const p of (Array.isArray(list) ? list : []).slice(0, 50)) {
    const host = Number(p?.host);
    const cont = Number(p?.container);
    const proto = p?.proto === 'udp' ? 'udp' : 'tcp';
    const ip = p?.ip === '0.0.0.0' ? '0.0.0.0' : '127.0.0.1'; // only this server unless asked
    if (!Number.isInteger(cont) || cont < 1 || cont > 65535) throw fail(400, 'Port: the container port is 1 to 65535.');
    if (p?.host != null && p.host !== '' && (!Number.isInteger(host) || host < 1 || host > 65535)) throw fail(400, 'Port: the host port is 1 to 65535.');
    const key = `${cont}/${proto}`;
    if (!PORT_RE.test(key)) throw fail(400, 'Bad port.');
    exposed[key] = {};
    if (p?.host != null && p.host !== '') (bindings[key] ||= []).push({ HostIp: ip, HostPort: String(host) });
  }
  return { exposed, bindings };
}

/**
 * The New-container form → Docker's create body + what makes it risky.
 * body = { name, image, env: ['K=V'], cmd: ['arg'], ports: [...], volumes:
 *   [{ source (a volume name OR an absolute host path), target, readOnly }],
 *   restart, memoryMB, cpus, labels: {},
 *   // risky ones:
 *   privileged, network ('bridge' | a network name | 'host'), pid ('host'),
 *   ipc ('host'), capAdd: [], devices: [], securityOpt: [], usernsMode }
 * + an AI-agent image (OpenClaw, Hermes Agent) is risky by itself (AGENT_IMAGES).
 */
// AI AGENTS THAT RUN TOOLS (Phase 20): OpenClaw and Hermes Agent run
// commands, browse and send messages on their own — so a container from one
// of their images is RISKY (the server code), whatever else it asks for.
// Matched on the image's LAST path part: "openclaw" (ghcr.io/openclaw/
// openclaw:…, a local build "openclaw:local"), "hermes-agent"
// (nousresearch/hermes-agent:…).
const AGENT_IMAGES = [
  [/(^|\/)openclaw([:@]|$)/i, 'OpenClaw'],
  [/(^|\/)hermes-agent([:@]|$)/i, 'Hermes Agent'],
];
const agentWhy = (image) => {
  const hit = AGENT_IMAGES.find(([re]) => re.test(String(image)));
  return hit ? `runs ${hit[1]}, an AI agent that runs tools` : null;
};

function checkCreate(body) {
  const b = body || {};
  const known = new Set(['name', 'image', 'env', 'cmd', 'ports', 'volumes', 'restart', 'memoryMB', 'cpus', 'shmSizeMB', 'labels', 'privileged', 'network', 'pid', 'ipc', 'capAdd', 'devices', 'gpus', 'securityOpt', 'usernsMode']);
  for (const k of Object.keys(b).sort()) if (!known.has(k)) throw fail(400, `Unknown setting "${k}" — not passed on to Docker.`);
  const risky = [];
  const name = b.name ? ref(b.name, 'container name') : undefined;
  const Image = imageRef(b.image);
  const Env = (Array.isArray(b.env) ? b.env : []).slice(0, 200).map((e) => {
    if (!ENV_RE.test(String(e))) throw fail(400, `Environment: KEY=value lines (${String(e).slice(0, 40)}).`);
    return String(e);
  });
  const Cmd = Array.isArray(b.cmd) && b.cmd.length ? b.cmd.slice(0, 50).map((a) => String(a).slice(0, 2000)) : undefined;
  const { exposed, bindings } = cleanPorts(b.ports);
  if (Object.values(bindings).flat().some((x) => x.HostIp === '0.0.0.0')) risky.push('publishes a port to the outside world (0.0.0.0)');
  const Binds = [];
  const Mounts = [];
  for (const v of (Array.isArray(b.volumes) ? b.volumes : []).slice(0, 30)) {
    const source = String(v?.source || '');
    const target = String(v?.target || '');
    if (!target.startsWith('/') || target.includes('..') || /[\s:,]/.test(target)) throw fail(400, 'Volume: the path inside the container is absolute (no spaces, : or ,).');
    if (source.startsWith('/')) {
      if (source.includes('..') || /[\s:,]/.test(source)) throw fail(400, 'Volume: a host folder is an absolute path (no spaces, : or ,).');
      const n = source.replace(/\/+$/, '') || '/';
      // The folder itself, anything under it (except under "/", which is everything),
      // or a parent of it (mounting /var hands over /var/run/docker.sock).
      if (NEVER_BIND.some((x) => n === x || (x !== '/' && inside(n, x)) || inside(x, n))) throw fail(403, `${n} is never mounted into a container — it would hand over this server.`);
      risky.push(`mounts the host folder ${n}`);
      Binds.push(`${n}:${target}${v?.readOnly ? ':ro' : ''}`);
    } else {
      ref(source, 'volume name');
      Mounts.push({ Type: 'volume', Source: source, Target: target, ReadOnly: Boolean(v?.readOnly) });
    }
  }
  const restart = RESTART.includes(b.restart) ? b.restart : 'unless-stopped';
  const memoryMB = b.memoryMB ? Math.round(Number(b.memoryMB)) : 0;
  if (memoryMB && (memoryMB < 6 || memoryMB > 1024 * 1024)) throw fail(400, 'Memory limit: 6 MB or more.');
  const cpus = b.cpus ? Number(b.cpus) : 0;
  if (cpus && (!(cpus > 0) || cpus > 512)) throw fail(400, 'CPU limit: e.g. 0.5 or 2.');
  // Shared memory (/dev/shm) — what vLLM needs instead of the host's IPC. Not risky.
  const shmSizeMB = b.shmSizeMB ? Math.round(Number(b.shmSizeMB)) : 0;
  if (shmSizeMB && (shmSizeMB < 1 || shmSizeMB > 65536)) throw fail(400, 'Shared memory: 1 MB to 64 GB.');
  const Labels = {};
  for (const [k, v] of Object.entries(b.labels || {})
    .sort(([x], [y]) => (x < y ? -1 : x > y ? 1 : 0))
    .slice(0, 50)) {
    if (!/^[a-zA-Z0-9._/-]{1,128}$/.test(k)) throw fail(400, 'Bad label name.');
    Labels[k] = String(v).slice(0, 1000);
  }
  Labels['org.behemoth.created-by'] = 'vessels';
  const HostConfig = { PortBindings: bindings, RestartPolicy: { Name: restart }, ...(Binds.length ? { Binds } : {}), ...(Mounts.length ? { Mounts } : {}), ...(memoryMB ? { Memory: memoryMB * 1024 * 1024 } : {}), ...(cpus ? { NanoCpus: Math.round(cpus * 1e9) } : {}), ...(shmSizeMB ? { ShmSize: shmSizeMB * 1024 * 1024 } : {}) };
  // ---- the risky switches (server code) ----
  if (b.privileged === true) {
    risky.push('privileged (full access to the host)');
    HostConfig.Privileged = true;
  }
  const network = String(b.network || 'bridge');
  if (network === 'host') {
    risky.push("uses the host's network");
    HostConfig.NetworkMode = 'host';
  } else if (network !== 'bridge') HostConfig.NetworkMode = ref(network, 'network');
  if (b.pid === 'host') {
    risky.push("sees the host's processes (PID host)");
    HostConfig.PidMode = 'host';
  }
  if (b.ipc === 'host') {
    risky.push("shares the host's IPC");
    HostConfig.IpcMode = 'host';
  }
  if (b.usernsMode === 'host') {
    risky.push('no user-namespace isolation');
    HostConfig.UsernsMode = 'host';
  }
  const capAdd = (Array.isArray(b.capAdd) ? b.capAdd : []).map((c) => {
    if (!/^(CAP_)?[A-Z_]{2,40}$/.test(String(c))) throw fail(400, 'Bad capability.');
    return String(c);
  });
  if (capAdd.length) {
    risky.push(`extra capabilities: ${capAdd.join(', ')}`);
    HostConfig.CapAdd = capAdd;
  }
  const devices = (Array.isArray(b.devices) ? b.devices : []).map((d) => {
    const p = String(d);
    if (!/^\/dev\/[A-Za-z0-9._/-]{1,100}$/.test(p) || p.includes('..')) throw fail(400, 'Devices: /dev/… paths.');
    return { PathOnHost: p, PathInContainer: p, CgroupPermissions: 'rwm' };
  });
  if (devices.length) {
    risky.push(`host devices: ${devices.map((d) => d.PathOnHost).join(', ')}`);
    HostConfig.Devices = devices;
  }
  // The host's GPUs (NVIDIA): all of them, or a number.
  if (b.gpus != null && b.gpus !== '' && b.gpus !== false) {
    const n = b.gpus === 'all' ? -1 : Number(b.gpus);
    if (n !== -1 && (!Number.isInteger(n) || n < 1 || n > 16)) throw fail(400, 'GPUs: "all" or 1 to 16.');
    risky.push(`uses the host's GPUs (${n === -1 ? 'all' : n})`);
    HostConfig.DeviceRequests = [{ Driver: 'nvidia', Count: n, Capabilities: [['gpu']] }];
  }
  const secOpt = (Array.isArray(b.securityOpt) ? b.securityOpt : []).map((o) => String(o).slice(0, 200));
  if (secOpt.length) {
    risky.push(`security options: ${secOpt.join(', ')}`);
    HostConfig.SecurityOpt = secOpt;
  }
  if (agentWhy(Image)) risky.push(agentWhy(Image));
  return { name, create: { Image, Env, ...(Cmd ? { Cmd } : {}), ExposedPorts: exposed, Labels, HostConfig }, risky };
}

/**
 * A whole compose project (Docker's own normalised config: `docker compose
 * config --format json`) → { services: [{ name, image }], risky: [reasons] }.
 * The same rules as one container: a never-mount anywhere → refused (403);
 * privileged, host network / PID / IPC, capabilities, devices, security
 * options, host-folder mounts and ports on every interface → risky (the
 * SERVER code). Checked again at every "up": the file can change.
 */
function composeRisky(cfg) {
  const risky = [];
  const services = [];
  for (const [name, sv] of Object.entries(cfg?.services || {}).sort(([x], [y]) => (x < y ? -1 : x > y ? 1 : 0))) {
    services.push({ name, image: sv.image || (sv.build ? '(built here)' : '?') });
    const why = (r) => risky.push(`${name}: ${r}`);
    if (sv.privileged) why('privileged (full access to the host)');
    if (sv.network_mode === 'host') why("uses the host's network");
    if (sv.pid === 'host') why("sees the host's processes");
    if (sv.ipc === 'host') why("shares the host's IPC");
    if (sv.userns_mode === 'host') why('no user-namespace isolation');
    if (sv.cap_add?.length) why(`extra capabilities: ${sv.cap_add.join(', ')}`);
    if (sv.devices?.length) why('host devices');
    // no-new-privileges only HARDENS a container — not risky.
    const secOpt = (sv.security_opt || []).filter((o) => !/^no-new-privileges(:true)?$/.test(String(o)));
    if (secOpt.length) why(`security options: ${secOpt.join(', ')}`);
    if (sv.gpus || sv.deploy?.resources?.reservations?.devices?.length) why("uses the host's GPUs");
    if (sv.image && agentWhy(sv.image)) why(agentWhy(sv.image));
    for (const v of sv.volumes || []) {
      if (v.type !== 'bind') continue;
      const n = String(v.source || '').replace(/\/+$/, '') || '/';
      if (NEVER_BIND.some((x) => n === x || (x !== '/' && inside(n, x)) || inside(x, n))) throw fail(403, `${name}: ${n} is never mounted into a container — it would hand over this server.`);
      why(`mounts the host folder ${n}`);
    }
    for (const p of sv.ports || []) if (p.published && (!p.host_ip || p.host_ip === '0.0.0.0' || p.host_ip === '::')) why(`publishes port ${p.published} to the outside world`);
  }
  return { services, risky };
}

/** A command to run inside a container (exec): an argv, no shell unless asked for by name. */
function cleanExec(cmd) {
  const argv = Array.isArray(cmd) ? cmd.map(String) : String(cmd || '').trim().split(/\s+/).filter(Boolean);
  if (!argv.length || argv.length > 50 || argv.some((a) => a.length > 2000 || a.includes('\0'))) throw fail(400, 'Command: one line, up to 50 words.');
  return argv;
}

module.exports = { ref, imageRef, checkCreate, cleanExec, composeRisky, NEVER_BIND };
