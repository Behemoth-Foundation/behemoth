/**
 * =============================================================================
 * agent/lib/allow.js — The agent's allow-list + its code gate
 * =============================================================================
 * Behemoth can only make this agent touch what is on its ALLOW-LIST
 * (/etc/behemoth-agent/allow.d/<id>.json, root 0600). An entry is added only
 * with a code from this agent's own authenticator entry ("Behemoth agent —
 * <host>"), whose secret only root here knows — so a hijacked Behemoth can't
 * add anything by itself. Two kinds:
 *
 *   site    one site's files + process:
 *             { kind:'site', id:<siteId>, name, root, envFile, envExample,
 *               logs:[{path, format}], process:{kind, name, user?} }
 *           → its .env can be read (no code) and written (code), its logs are
 *             shipped to the SOC, its process can be restarted (no code).
 *   deploy  one deploy config: { kind:'deploy', id, siteId, name, script,
 *             cwd, user, timeoutMin, env } → run it (code).
 *
 * Every entry also stores `hash` (fingerprint of what was approved — MUST
 * match server/src/agents/hash.js), approvedBy, approvedAt. Behemoth sees
 * the list (ids + hashes) with every poll, so it knows what's approved and
 * whether its copy changed since.
 *
 * The checks here are deliberately strict: an "env file" must look like one
 * and live inside the site's folder, logs live in the site's folder or
 * /var/log, nothing inside this agent's own folders or the usual secrets.
 * =============================================================================
 */

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const totp = require('./totp');
const { PATHS, fail, log, run, readJson, writeJsonAtomic, readSecretFile } = require('./util');

const ID_RE = /^[0-9a-f]{24}$/;
const USER_RE = /^[a-z_][a-z0-9_-]{0,31}$/;
const ENV_KEY_RE = /^[A-Z_][A-Z0-9_]{0,63}$/;

/**
 * SECURITY: environment variables a deploy config may NOT set.
 * These change WHAT a program runs or loads (not just its settings): e.g.
 * BASH_ENV makes every bash script source a file first, LD_PRELOAD loads a
 * library into every program, PATH / HOME / GIT_* decide which binaries and
 * config files are used. Behemoth (the unprivileged process) sends the
 * config for approval and a person approves it with a server code — but the
 * code doesn't prove the person SAW these values, so a hijacked Behemoth could
 * slip one in next to a perfectly safe, root-owned script. Refused at
 * approval AND re-checked at every run (older entries on disk).
 * Keep identical in ops-helper/helper.js and agent/lib/allow.js.
 */
const RISKY_ENV = new Set(['PATH', 'HOME', 'USER', 'LOGNAME', 'SHELL', 'TMPDIR', 'BASH_ENV', 'ENV', 'SHELLOPTS', 'BASHOPTS', 'PS4', 'IFS', 'PROMPT_COMMAND', 'GLOBIGNORE', 'CDPATH', 'NODE_OPTIONS', 'NODE_PATH', 'NODE_EXTRA_CA_CERTS', 'PERL5OPT', 'PERL5LIB', 'PERLLIB', 'PERL5DB', 'RUBYOPT', 'RUBYLIB', 'GEM_HOME', 'GEM_PATH', 'BUNDLE_GEMFILE', 'GCONV_PATH', 'LOCPATH', 'NLSPATH', 'HOSTALIASES', 'RESOLV_HOST_CONF', 'JAVA_TOOL_OPTIONS', '_JAVA_OPTIONS', 'JDK_JAVA_OPTIONS', 'CLASSPATH', 'PHPRC', 'PHP_INI_SCAN_DIR', 'XDG_CONFIG_HOME', 'XDG_DATA_HOME', 'XDG_CONFIG_DIRS', 'XDG_DATA_DIRS', 'SSH_ASKPASS', 'SUDO_ASKPASS', 'EDITOR', 'VISUAL', 'PAGER', 'LESSOPEN', 'LESSCLOSE', 'MANPAGER', 'BROWSER', 'DOTNET_STARTUP_HOOKS', 'OPENSSL_CONF', 'OPENSSL_ENGINES', 'SYSTEMD_EDITOR', 'SYSTEMD_PAGER']);
const RISKY_PREFIXES = ['LD_', 'DYLD_', 'GIT_', 'NPM_CONFIG_', 'YARN_', 'PYTHON', 'MALLOC_', 'GLIBC_', 'BASH_FUNC_', 'COMPOSER_', 'CARGO_', 'RUSTC', 'GO'];
// Harmless names those prefixes would also catch.
const SAFE_ENV = new Set(['PYTHONUNBUFFERED', 'PYTHONDONTWRITEBYTECODE', 'PYTHONIOENCODING', 'GOMAXPROCS', 'GOGC']);
function riskyEnv(k) {
  if (SAFE_ENV.has(k)) return false;
  return RISKY_ENV.has(k) || RISKY_PREFIXES.some((p) => k.startsWith(p));
}

/** Every env name in a stored / sent config, checked → throws 400 naming the first risky one. */
function checkEnvNames(env) {
  for (const k of Object.keys(env || {})) {
    if (riskyEnv(k)) throw fail(400, `Environment: ${k} can't be set for a deploy — it changes which programs or files run (set it inside the script instead).`);
  }
}

/**
 * A ROOT run's working folder: like the script, it and every folder above it
 * must be root-owned and not writable by group / others — scripts often run
 * ./something or read ./.env from there.
 */
function checkRootCwd(cwd) {
  for (let p = fs.realpathSync(cwd); ; p = path.dirname(p)) {
    const s = fs.statSync(p);
    if (s.uid !== 0 || s.mode & 0o022) throw fail(400, `Running as root needs the working folder ${p} to be owned by root and not writable by group / others.`);
    if (p === '/') break;
  }
}
const PROCESS_NAME_RE = /^[\w@.-]{1,100}$/;
const LOG_FORMATS = ['nginx', 'json-ecs', 'syslog', 'plain'];

// Folders a site can never be (the same list as server/src/sites/index.js).
const BAD_ROOTS = new Set(['/', '/bin', '/boot', '/dev', '/etc', '/home', '/lib', '/lib64', '/opt', '/proc', '/root', '/run', '/sbin', '/srv', '/sys', '/tmp', '/usr', '/var', '/var/www', '/var/log', '/var/lib']);
// Never readable / writable through the agent, whatever is approved.
const NEVER = [PATHS.etc, PATHS.state, '/etc/shadow', '/etc/gshadow', '/etc/sudoers', '/etc/sudoers.d', '/root/.ssh', '/proc', '/sys', '/dev', '/boot'];

// -----------------------------------------------------------------------------
// Fingerprints (MUST match server/src/agents/hash.js)
// -----------------------------------------------------------------------------
const h = (v) => crypto.createHash('sha256').update(JSON.stringify(v)).digest('hex').slice(0, 16);
const siteHash = (e) =>
  h(['site', String(e.root || ''), String(e.envFile || ''), String(e.envExample || ''), (e.logs || []).map((l) => [String(l.path), String(l.format)]).sort(), [String(e.process?.kind || 'none'), String(e.process?.name || '')]]);
// Pairs in the order Array#sort() gives ("k,v" as text), and — when two
// pairs read the same as text (only with a "," in a name) — by name, so the
// Go agent (which can't know the order the keys came in) agrees every time.
const pairOrder = (a, b) => {
  const x = `${a}`;
  const y = `${b}`;
  if (x !== y) return x < y ? -1 : 1;
  return a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0;
};
const deployHash = (e) => h(['deploy', String(e.script || ''), String(e.cwd || ''), String(e.user || ''), Math.round(Number(e.timeoutMin) || 30), Object.entries(e.env || {}).map(([k, v]) => [k, String(v)]).sort(pairOrder)]);

// -----------------------------------------------------------------------------
// The code gate (same rules as Behemoth's root ops helper)
// -----------------------------------------------------------------------------
const failures = [];
function locked() {
  const cutoff = Date.now() - 15 * 60_000;
  while (failures.length && failures[0] < cutoff) failures.shift();
  return failures.length >= 5;
}
const stepFile = () => path.join(PATHS.state, 'last-step');

/** A fresh, correct agent code — or a 403 / 429. Used codes are remembered across restarts. */
function checkCode(code, who) {
  if (locked()) throw fail(429, 'Too many wrong agent codes — this agent is locked for 15 minutes.', 'LOCKED');
  const secret = readSecretFile(PATHS.totp, 'The agent code secret').trim();
  let last = 0;
  try {
    last = Number(fs.readFileSync(stepFile(), 'utf8')) || 0;
  } catch {
    /* none yet */
  }
  const step = /^\d{6}$/.test(String(code || '')) ? totp.verify(secret, String(code), { afterStep: last }) : null;
  if (!step) {
    failures.push(Date.now());
    log(`${who}: WRONG agent code (${failures.length} in 15 min)`);
    throw fail(403, 'Wrong or already-used agent code (the "Behemoth agent" entry for this server in your authenticator).', 'BAD_CODE');
  }
  fs.writeFileSync(stepFile(), String(step), { mode: 0o600 });
}

// -----------------------------------------------------------------------------
// Path rules
// -----------------------------------------------------------------------------
const inside = (p, dir) => p === dir || p.startsWith(`${dir.replace(/\/$/, '')}/`);

/** An absolute, clean path that isn't one of the never-touch places. */
function cleanPath(p, label) {
  const s = String(p || '').trim();
  if (!s) return '';
  if (!s.startsWith('/') || s.includes('\0') || s.split('/').includes('..')) throw fail(400, `${label}: an absolute path without "..".`);
  const n = path.normalize(s);
  if (NEVER.some((x) => inside(n, x))) throw fail(400, `${label}: ${n} can't be used through the agent.`);
  return n;
}

/** The real path (symlinks resolved) — it must still obey the rules. */
function realOf(p, label) {
  let real = p;
  try {
    real = fs.realpathSync(p);
  } catch {
    // Doesn't exist yet: check its folder.
    try {
      real = path.join(fs.realpathSync(path.dirname(p)), path.basename(p));
    } catch {
      throw fail(400, `${label}: the folder ${path.dirname(p)} doesn't exist.`);
    }
  }
  return cleanPath(real, label);
}

function regularOrMissing(p, label, { mustExist = false } = {}) {
  try {
    const st = fs.statSync(p);
    if (!st.isFile()) throw fail(400, `${label}: ${p} is not a regular file.`);
  } catch (err) {
    if (err.status) throw err;
    if (mustExist) throw fail(400, `${label}: ${p} doesn't exist.`);
  }
}

// -----------------------------------------------------------------------------
// Checking what Behemoth asks to approve
// -----------------------------------------------------------------------------
async function userInfo(name) {
  if (!USER_RE.test(String(name))) throw fail(400, 'Run as: a Linux user name.');
  const r = await run('getent', ['passwd', name]);
  const f = r.stdout.trim().split(':');
  if (!r.ok || f.length < 7) throw fail(400, `There's no user "${name}" on this server.`);
  return { uid: Number(f[2]), gid: Number(f[3]), home: f[5] };
}

/** Same rules as the root ops helper's checkScript (ops-helper/helper.js). */
async function checkScript(script, user) {
  if (!String(script).startsWith('/')) throw fail(400, 'Script: an absolute path.');
  let real;
  try {
    real = fs.realpathSync(script);
  } catch {
    throw fail(400, `${script} doesn't exist.`);
  }
  cleanPath(real, 'Script');
  const st = fs.statSync(real);
  if (!st.isFile()) throw fail(400, `${real} is not a file.`);
  if (!(st.mode & 0o111)) throw fail(400, `${real} isn't executable — chmod +x it (and give it a #! line).`);
  if (st.mode & 0o002) throw fail(400, `${real} is writable by everyone — anyone could change what runs. chmod o-w it.`);
  const u = await userInfo(user);
  if (u.uid === 0) {
    for (let p = real; ; p = path.dirname(p)) {
      const s = fs.statSync(p);
      if (s.uid !== 0 || s.mode & 0o022) throw fail(400, `Running as root needs ${p} to be owned by root and not writable by group / others.`);
      if (p === '/') break;
    }
  } else {
    if (st.uid !== 0 && st.uid !== u.uid) throw fail(400, `${real} belongs to another user — it must belong to root or to ${user} (who it runs as).`);
    const dir = fs.statSync(path.dirname(real));
    if (dir.mode & 0o002 && !(dir.mode & 0o1000)) throw fail(400, `${path.dirname(real)} is writable by everyone — keep deploy scripts somewhere safer.`);
  }
  return real;
}

async function checkProcess(p, root) {
  const kind = ['systemd', 'pm2', 'docker'].includes(p?.kind) ? p.kind : 'none';
  if (kind === 'none') return { kind: 'none', name: '' };
  const name = String(p.name || '');
  if (!PROCESS_NAME_RE.test(name)) throw fail(400, 'Process name: letters, digits and @ . _ - only.');
  if (kind === 'systemd') {
    const r = await run('systemctl', ['cat', '--no-pager', name.includes('.') ? name : `${name}.service`]);
    if (!r.ok) throw fail(400, `There's no systemd unit "${name}" on this server.`);
    return { kind, name };
  }
  if (kind === 'docker') {
    const r = await run('docker', ['inspect', '--format', '{{.Name}}', name]);
    if (!r.ok) throw fail(400, `There's no Docker container "${name}" on this server (or Docker isn't installed).`);
    return { kind, name };
  }
  // PM2 belongs to a user: the owner of the site's folder.
  const st = fs.statSync(root);
  const r = await run('getent', ['passwd', String(st.uid)]);
  const user = r.stdout.split(':')[0];
  if (!user || st.uid === 0) throw fail(400, `PM2: the site folder ${root} must belong to the user that runs PM2 (not root).`);
  return { kind, name, user };
}

/** What Behemoth sent for a site → a clean entry (throws 400 saying why not). */
async function cleanSite(e) {
  if (!ID_RE.test(String(e?.id || ''))) throw fail(400, 'Bad site id.');
  const root = realOf(cleanPath(e.root, 'Folder'), 'Folder');
  if (BAD_ROOTS.has(root)) throw fail(400, `${root} is a system folder — use the site's own folder.`);
  if (!fs.existsSync(root) || !fs.statSync(root).isDirectory()) throw fail(400, `Folder: ${root} doesn't exist on this server.`);
  const envLike = (p, label) => {
    if (!p) return '';
    const real = realOf(cleanPath(p, label), label);
    if (!inside(real, root)) throw fail(400, `${label}: must be inside the site's folder (${root}).`);
    if (!/env/i.test(path.basename(real))) throw fail(400, `${label}: ${path.basename(real)} doesn't look like an env file.`);
    return real;
  };
  const envFile = envLike(e.envFile, '.env file');
  if (envFile) regularOrMissing(envFile, '.env file');
  const envExample = envLike(e.envExample, '.env.example');
  if (envExample) regularOrMissing(envExample, '.env.example', { mustExist: true });
  const logs = (Array.isArray(e.logs) ? e.logs : []).slice(0, 10).map((l, i) => {
    const label = `Log ${i + 1}`;
    const real = realOf(cleanPath(l.path, label), label);
    if (!inside(real, root) && !inside(real, '/var/log')) throw fail(400, `${label}: logs must be in the site's folder or /var/log.`);
    regularOrMissing(real, label);
    return { path: real, format: LOG_FORMATS.includes(l.format) ? l.format : 'plain' };
  });
  const proc = await checkProcess(e.process, root);
  // The hash is over what BEHEMOTH sent (so its copy compares equal), the
  // stored entry is what was checked here.
  return { kind: 'site', id: e.id, name: String(e.name || '').slice(0, 80), root, envFile, envExample, logs, process: proc, hash: siteHash(e) };
}

async function cleanDeploy(e) {
  if (!ID_RE.test(String(e?.id || ''))) throw fail(400, 'Bad deploy config id.');
  const user = String(e.user || '');
  const script = await checkScript(String(e.script || ''), user);
  const cwd = String(e.cwd || path.dirname(script));
  cleanPath(cwd, 'Working folder');
  if (!fs.existsSync(cwd) || !fs.statSync(cwd).isDirectory()) throw fail(400, `Working folder ${cwd} doesn't exist.`);
  const timeoutMin = Math.round(Number(e.timeoutMin) || 30);
  if (timeoutMin < 1 || timeoutMin > 240) throw fail(400, 'Time limit: 1 to 240 minutes.');
  const env = {};
  for (const [k, v] of Object.entries(e.env || {})) {
    if (!ENV_KEY_RE.test(k) || /[\r\n\0]/.test(String(v))) throw fail(400, `Environment: bad variable ${k}.`);
    env[k] = String(v);
  }
  checkEnvNames(env);
  if ((await userInfo(user)).uid === 0) checkRootCwd(cwd);
  return { kind: 'deploy', id: e.id, siteId: ID_RE.test(String(e.siteId)) ? e.siteId : null, name: String(e.name || '').slice(0, 120), script, cwd, user, timeoutMin, env, hash: deployHash(e) };
}

// -----------------------------------------------------------------------------
// The list on disk
// -----------------------------------------------------------------------------
function list() {
  let files = [];
  try {
    files = fs.readdirSync(PATHS.allow).filter((f) => /^[0-9a-f]{24}\.json$/.test(f));
  } catch {
    return [];
  }
  return files.map((f) => readJson(path.join(PATHS.allow, f))).filter((e) => e && ID_RE.test(String(e.id)));
}

const get = (id, kind) => {
  if (!ID_RE.test(String(id || ''))) return null;
  const e = readJson(path.join(PATHS.allow, `${id}.json`));
  return e && (!kind || e.kind === kind) ? e : null;
};

/** Add / replace an entry — checks FIRST (a bad request doesn't cost a code), then the code. */
async function approve(entry, code, who) {
  const clean = entry?.kind === 'deploy' ? await cleanDeploy(entry) : entry?.kind === 'site' ? await cleanSite(entry) : null;
  if (!clean) throw fail(400, 'Unknown kind of approval.');
  checkCode(code, who);
  fs.mkdirSync(PATHS.allow, { recursive: true, mode: 0o700 });
  writeJsonAtomic(path.join(PATHS.allow, `${clean.id}.json`), { ...clean, approvedBy: who, approvedAt: new Date().toISOString() });
  log(`${who}: approved ${clean.kind} ${clean.name || clean.id}`);
  return { id: clean.id, kind: clean.kind, hash: clean.hash };
}

function remove(id, code, who) {
  if (!ID_RE.test(String(id || ''))) throw fail(400, 'Bad id.');
  checkCode(code, who);
  fs.rmSync(path.join(PATHS.allow, `${id}.json`), { force: true });
  log(`${who}: removed ${id} from the allow-list`);
  return { ok: true };
}

/** What Behemoth sees with every poll (no paths — it has its own copy). */
const summary = () => list().map((e) => ({ id: e.id, kind: e.kind, name: e.name, hash: e.hash, approvedBy: e.approvedBy, approvedAt: e.approvedAt }));

/** At every run of an approved deploy: the env names and (as root) the working folder, again. */
async function checkRunSafety(e) {
  checkEnvNames(e.env);
  if ((await userInfo(e.user)).uid === 0) checkRootCwd(e.cwd);
}

module.exports = { approve, remove, list, get, summary, checkCode, checkScript, checkRunSafety, riskyEnv, siteHash, deployHash, inside, cleanPath, LOG_FORMATS };
