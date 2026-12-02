#!/usr/bin/env node
/**
 * =============================================================================
 * scripts/sign-agent.js — Sign an agent release (agent self-updates)
 * =============================================================================
 * Agents only install updates signed by a Behemoth RELEASE key that is built
 * into them (agent/lib/release.js RELEASE_KEYS). The private key stays with
 * whoever cuts releases — NEVER in the repo, never on a Behemoth server.
 *
 *   node scripts/sign-agent.js keygen <folder outside the repo>
 *       Makes the key pair: <folder>/behemoth-release.key (mode 600) and
 *       prints the public key line for RELEASE_KEYS. Refuses to overwrite.
 *
 *   node scripts/sign-agent.js sign --key <behemoth-release.key>
 *                                   [--dir agent] [--product behemoth-agent-node]
 *                                   [--version 0.2.0]
 *       Lists every file of the agent folder with its SHA-256, signs that
 *       list and writes <dir>/release.json (version from <dir>/package.json
 *       unless --version; the Go agent's folders: scripts/build-agent-go.sh).
 *
 *   node scripts/sign-agent.js verify [--dir agent]
 *       Does <dir>/release.json still match the folder? (the check script
 *       warns when the agent changed after it was signed)
 *
 * Format: see agent/lib/release.js. The same release.json is checked by the
 * Go agent (stdlib crypto/ed25519) — the manifest is signed as a string.
 * =============================================================================
 */

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');

const SIG_PREFIX = 'behemoth-release-v1\n';
const ROOT = path.join(__dirname, '..');

const keyId = (spkiB64) => crypto.createHash('sha256').update(Buffer.from(spkiB64, 'base64')).digest('hex').slice(0, 16);

/** Every file the agent bundle carries (the tarball skips the same things). */
function listFiles(dir) {
  const out = {};
  const walk = (rel) => {
    for (const ent of fs.readdirSync(path.join(dir, rel), { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      if (ent.name === 'node_modules' || ent.name.startsWith('._') || ent.name === '.DS_Store') continue;
      const r = rel ? `${rel}/${ent.name}` : ent.name;
      if (ent.isDirectory()) walk(r);
      else if (ent.isFile() && r !== 'release.json') out[r] = crypto.createHash('sha256').update(fs.readFileSync(path.join(dir, r))).digest('hex');
    }
  };
  walk('');
  return out;
}

/** The manifest STRING for `dir` (version from its package.json unless given). */
function buildManifest(dir, { product = 'behemoth-agent-node', version } = {}) {
  const v = version || JSON.parse(fs.readFileSync(path.join(dir, 'package.json'), 'utf8')).version;
  return JSON.stringify({ product, version: v, files: listFiles(dir) });
}

/** Sign a manifest string with an Ed25519 private KeyObject → release.json object. */
function signManifest(manifest, privateKey) {
  const spki = crypto.createPublicKey(privateKey).export({ type: 'spki', format: 'der' }).toString('base64');
  const signature = crypto.sign(null, Buffer.from(SIG_PREFIX + manifest, 'utf8'), privateKey).toString('base64');
  return { manifest, keyId: keyId(spki), signature };
}

function args(argv) {
  const out = { _: [] };
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i].startsWith('--')) out[argv[i].slice(2)] = argv[(i += 1)];
    else out._.push(argv[i]);
  }
  return out;
}

function main() {
  const a = args(process.argv.slice(2));
  const cmd = a._[0];
  const dir = path.resolve(a.dir || path.join(ROOT, 'agent'));
  if (cmd === 'keygen') {
    const folder = a._[1];
    if (!folder) throw new Error('Usage: sign-agent.js keygen <folder outside the repo>');
    const abs = path.resolve(folder);
    if (abs === ROOT || abs.startsWith(`${ROOT}${path.sep}`)) throw new Error('Keep the release key OUTSIDE the repo.');
    const file = path.join(abs, 'behemoth-release.key');
    if (fs.existsSync(file)) throw new Error(`${file} already exists — refusing to overwrite a release key.`);
    fs.mkdirSync(abs, { recursive: true, mode: 0o700 });
    const { privateKey, publicKey } = crypto.generateKeyPairSync('ed25519');
    fs.writeFileSync(file, privateKey.export({ type: 'pkcs8', format: 'pem' }), { mode: 0o600, flag: 'wx' });
    const spki = publicKey.export({ type: 'spki', format: 'der' }).toString('base64');
    console.log(`✔  ${file} (keep it safe and backed up — losing it means agents need a manual reinstall to trust a new key)`);
    console.log(`   keyId ${keyId(spki)}`);
    console.log('   Put this line in RELEASE_KEYS (agent/lib/release.js) and the Go agent\'s releaseKeys:');
    console.log(`   '${spki}',`);
    return;
  }
  if (cmd === 'sign') {
    if (!a.key) throw new Error('Usage: sign-agent.js sign --key <behemoth-release.key> [--dir agent]');
    const key = crypto.createPrivateKey(fs.readFileSync(a.key, 'utf8'));
    const doc = signManifest(buildManifest(dir, { product: a.product, version: a.version }), key);
    fs.writeFileSync(path.join(dir, 'release.json'), `${JSON.stringify(doc, null, 2)}\n`);
    const m = JSON.parse(doc.manifest);
    console.log(`✔  ${path.join(dir, 'release.json')} — ${m.product} ${m.version}, ${Object.keys(m.files).length} files, key ${doc.keyId}`);
    return;
  }
  if (cmd === 'verify') {
    const f = path.join(dir, 'release.json');
    if (!fs.existsSync(f)) {
      console.log('–  no release.json (agent self-updates are off until a release is signed)');
      return;
    }
    const doc = JSON.parse(fs.readFileSync(f, 'utf8'));
    const m = JSON.parse(doc.manifest);
    const now = listFiles(dir);
    const changed = [...new Set([...Object.keys(now), ...Object.keys(m.files)])].filter((k) => now[k] !== m.files[k]);
    if (changed.length) {
      console.error(`✖  release.json (${m.version}) doesn't match the agent folder: ${changed.slice(0, 5).join(', ')} — sign again`);
      process.exitCode = 1;
    } else console.log(`✔  release.json matches the agent folder (${m.version})`);
    return;
  }
  throw new Error('Usage: sign-agent.js keygen <folder> | sign --key <file> [--dir agent] | verify [--dir agent]');
}

if (require.main === module) {
  try {
    main();
  } catch (err) {
    console.error(`✖  ${err.message}`);
    process.exit(1);
  }
}

module.exports = { buildManifest, signManifest, listFiles, keyId, SIG_PREFIX };
