#!/usr/bin/env node
/**
 * =============================================================================
 * agent/cli.js — `behemoth-agent …` on the client's server (as root)
 * =============================================================================
 *   behemoth-agent enroll --url https://behemoth.example.com --token T
 *                         [--pin B64] [--name "Web 1"] [--no-host-logs]
 *                         [--new-code]
 *       Makes this agent's key pair (the private key never leaves this
 *       server), sets up its "Behemoth agent — <name>" code (shows the QR —
 *       scan it, then type a code to prove it works) and registers with
 *       Behemoth using the one-time token from the Sites app.
 *       --pin  Behemoth has a self-signed certificate: trust exactly the key
 *              with this SHA-256 (the Sites app puts it in the command).
 *       --no-host-logs  don't ship nginx / SSH / UFW logs to the SOC.
 *       --new-code      a new authenticator entry (else an existing one is kept).
 *   behemoth-agent status          what's set up + the allow-list
 *   behemoth-agent forget <id>     take an entry off the allow-list (root
 *                                  here needs no code)
 *   behemoth-agent new-code        a new authenticator entry (the old one stops)
 * =============================================================================
 */

const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const readline = require('node:readline');
const { spawnSync } = require('node:child_process');
const totp = require('./lib/totp');
const allow = require('./lib/allow');
const { client, fetchPinnedCert } = require('./lib/http');
const { PATHS, VERSION, readJson, writeJsonAtomic } = require('./lib/util');
const stats = require('./lib/stats');

const die = (msg) => {
  console.error(`✖  ${msg}`);
  process.exit(1);
};
const ok = (msg) => console.log(`✔  ${msg}`);

function args(argv) {
  const out = { _: [] };
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a.startsWith('--')) {
      const k = a.slice(2);
      if (['no-host-logs', 'new-code', 'yes'].includes(k)) out[k] = true;
      else out[k] = argv[(i += 1)];
    } else out._.push(a);
  }
  return out;
}

function ask(q) {
  // Read from the terminal even when the installer was piped into bash.
  let input;
  try {
    input = fs.createReadStream('/dev/tty');
  } catch {
    return Promise.resolve(null);
  }
  const rl = readline.createInterface({ input, output: process.stdout });
  return new Promise((res) => rl.question(q, (a) => (rl.close(), input.destroy(), res(a.trim()))));
}
const hasTty = () => {
  try {
    fs.closeSync(fs.openSync('/dev/tty', 'r'));
    return true;
  } catch {
    return false;
  }
};

/** Show the QR (qrencode, if there) + the text form of the secret. */
function showCode(secret, name) {
  const uri = totp.otpauthUri({ secret, account: name, issuer: 'Behemoth agent' });
  console.log('\nAdd this server\'s code to your authenticator app — entry "Behemoth agent: ' + name + '".');
  console.log('Behemoth asks for it to approve a script / .env / site on this server, to run a deploy and to save a .env.\n');
  const q = spawnSync('qrencode', ['-t', 'ANSIUTF8', uri], { stdio: ['ignore', 'inherit', 'ignore'] });
  if (q.status !== 0) console.log(`(No qrencode here — add it by hand.)\n${uri}\n`);
  console.log(`Secret (type it in instead of scanning): ${secret.replace(/(.{4})/g, '$1 ').trim()}\n`);
}

async function setupCode(name, fresh) {
  let secret = null;
  if (!fresh) {
    try {
      secret = fs.readFileSync(PATHS.totp, 'utf8').trim();
    } catch {
      /* none yet */
    }
  }
  if (secret) {
    ok('Keeping this server\'s existing authenticator entry (--new-code for a new one).');
    return;
  }
  secret = totp.generateSecret();
  showCode(secret, name);
  if (hasTty()) {
    for (let i = 0; i < 5; i += 1) {
      const code = await ask('Type the 6-digit code it shows now (proves the entry works): ');
      if (code && totp.verify(secret, code)) break;
      if (i === 4) die('The codes didn\'t match — run enroll again (and check the phone\'s clock).');
      console.log('That code doesn\'t match — try the current one.');
    }
  } else console.log('(No terminal to type a code into — make sure the entry is in your authenticator.)');
  fs.writeFileSync(PATHS.totp, `${secret}\n`, { mode: 0o600 });
  ok('Authenticator entry set up.');
}

async function enroll(a) {
  if (!a.url || !a.token) die('Usage: behemoth-agent enroll --url https://… --token … [--pin …] [--name …]');
  const url = new URL(a.url);
  if (url.protocol !== 'https:') die('Behemoth\'s address must be https://.');
  fs.mkdirSync(PATHS.etc, { recursive: true, mode: 0o700 });
  fs.chmodSync(PATHS.etc, 0o700);
  fs.mkdirSync(PATHS.allow, { recursive: true, mode: 0o700 });
  fs.mkdirSync(PATHS.state, { recursive: true, mode: 0o700 });
  const name = String(a.name || os.hostname()).slice(0, 60);

  if (a.pin) {
    const pem = await fetchPinnedCert(url.origin, a.pin).catch((e) => die(e.message));
    fs.writeFileSync(PATHS.ca, pem, { mode: 0o644 });
    ok('Behemoth\'s certificate matches the pin — trusted.');
  } else fs.rmSync(PATHS.ca, { force: true });

  // A new identity for every enrolment (the old one is useless once removed).
  const { privateKey, publicKey } = crypto.generateKeyPairSync('ed25519');
  fs.writeFileSync(PATHS.key, privateKey.export({ type: 'pkcs8', format: 'pem' }), { mode: 0o600 });

  await setupCode(name, a['new-code']);

  const s = stats.snapshot();
  const api = client({ url: url.origin, agentId: 'enroll', pin: a.pin || null }, privateKey);
  let r;
  try {
    r = await api.request('POST', '/api/agent/enroll', { token: a.token, publicKey: publicKey.export({ type: 'spki', format: 'der' }).toString('base64'), name, hostname: s.hostname, os: s.os, version: VERSION });
  } catch (err) {
    die(`Behemoth refused the enrolment: ${err.message}`);
  }
  writeJsonAtomic(PATHS.config, { url: url.origin, agentId: r.agentId, name: r.name || name, pin: a.pin || null, hostLogs: !a['no-host-logs'], enrolledAt: new Date().toISOString() });
  ok(`Enrolled as "${r.name || name}" (${r.agentId}).`);
}

function status() {
  const cfg = readJson(PATHS.config);
  if (!cfg) die('Not enrolled.');
  console.log(`Behemoth agent ${VERSION}\n  Behemoth:  ${cfg.url}${cfg.pin ? ' (pinned certificate)' : ''}\n  Agent:     ${cfg.name} (${cfg.agentId})\n  Host logs: ${cfg.hostLogs === false ? 'off' : 'nginx, SSH, UFW'}\n\nAllow-list:`);
  const list = allow.list();
  if (!list.length) console.log('  (empty — approve sites / deploy configs in Behemoth)');
  for (const e of list) console.log(`  ${e.id}  ${e.kind.padEnd(6)}  ${e.name || ''}  — approved by ${e.approvedBy} ${e.approvedAt}`);
}

function forget(id) {
  if (!allow.get(id)) die(`No entry ${id}.`);
  fs.rmSync(`${PATHS.allow}/${id}.json`, { force: true });
  ok(`Removed ${id} from the allow-list.`);
}

async function newCode() {
  const cfg = readJson(PATHS.config) || {};
  await setupCode(cfg.name || os.hostname(), true);
  console.log('The agent picks it up immediately (no restart needed).');
}

(async () => {
  if (process.getuid?.() !== 0) die('Run it as root (sudo behemoth-agent …).');
  const a = args(process.argv.slice(2));
  const cmd = a._[0];
  if (cmd === 'enroll') await enroll(a);
  else if (cmd === 'status') status();
  else if (cmd === 'forget') forget(a._[1]);
  else if (cmd === 'new-code') await newCode();
  else console.log('Usage: behemoth-agent enroll --url … --token … [--pin …] [--name …] [--no-host-logs] [--new-code]\n       behemoth-agent status | forget <id> | new-code');
})();
