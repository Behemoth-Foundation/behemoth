/**
 * =============================================================================
 * agent/lib/util.js — Small shared pieces of the Behemoth agent
 * =============================================================================
 *   PATHS          where the agent keeps things on its host
 *   run()          a program with a fixed PATH, never a shell
 *   fail()         an error with an HTTP-ish status + code (sent to Behemoth)
 *   log()          one line to stdout (→ journalctl -u behemoth-agent)
 *   readJson / writeJsonAtomic   root-only files, written atomically
 * =============================================================================
 */

const fs = require('node:fs');
const path = require('node:path');
const { execFile } = require('node:child_process');

const ETC = process.env.BEHEMOTH_AGENT_ETC || '/etc/behemoth-agent';
const STATE = process.env.BEHEMOTH_AGENT_STATE || '/var/lib/behemoth-agent';

const PATHS = {
  etc: ETC,
  config: path.join(ETC, 'agent.json'), // { url, agentId, name, pin, hostLogs }
  key: path.join(ETC, 'key.pem'), // the agent's Ed25519 private key
  ca: path.join(ETC, 'server.pem'), // Behemoth's self-signed certificate (pinned installs)
  totp: path.join(ETC, 'totp'), // the "Behemoth agent — <host>" code secret
  allow: path.join(ETC, 'allow.d'), // the allow-list: one JSON file per entry
  trusted: path.join(ETC, 'trusted'), // IPs / CIDRs the firewall never blocks
  state: STATE,
  cursors: path.join(STATE, 'cursors.json'), // where each log was read up to
  envBackups: path.join(STATE, 'env-backups'),
  blocks: path.join(STATE, 'blocks.json'), // firewall blocks + when they end
};

const VERSION = (() => {
  try {
    return require('../package.json').version;
  } catch {
    return '0.0.0';
  }
})();

const fail = (status, message, code) => Object.assign(new Error(message), { status, code });

const log = (msg) => console.log(`${new Date().toISOString()} ${msg}`);

const SAFE_ENV = { PATH: '/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin', LANG: 'C' };

/** Run a program (no shell) → { ok, code, stdout, stderr }. Never throws. */
function run(cmd, args, { timeout = 30_000, env } = {}) {
  return new Promise((resolve) => {
    execFile(cmd, args, { timeout, maxBuffer: 8 * 1024 * 1024, env: { ...SAFE_ENV, ...(env || {}) } }, (err, stdout, stderr) =>
      resolve({ ok: !err, code: err?.code ?? 0, stdout: String(stdout || ''), stderr: String(stderr || err?.message || '') }),
    );
  });
}

function readJson(file, fallback = null) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return fallback;
  }
}

/** Write a root-only (0600) JSON file without ever leaving a half-written one. */
function writeJsonAtomic(file, value, mode = 0o600) {
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, `${JSON.stringify(value, null, 2)}\n`, { mode });
  fs.renameSync(tmp, file);
}

/**
 * A secret file must be root's alone (owner root, no group / other bits) —
 * anything else means someone could read or swap it: refuse.
 */
function readSecretFile(file, what) {
  let st;
  try {
    st = fs.statSync(file);
  } catch {
    throw fail(503, `${what} is missing (${file}) — re-run the agent installer.`, 'AGENT_SETUP');
  }
  if (st.uid !== 0 || st.mode & 0o077) throw fail(503, `${file} must be owned by root with mode 600.`, 'AGENT_PERMS');
  return fs.readFileSync(file, 'utf8');
}

module.exports = { PATHS, VERSION, fail, log, run, readJson, writeJsonAtomic, readSecretFile };
