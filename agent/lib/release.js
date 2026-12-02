/**
 * =============================================================================
 * agent/lib/release.js — Is this a GENUINE Behemoth agent release?
 * =============================================================================
 * An agent update is only installed if it is signed by a Behemoth RELEASE
 * key — not by the Behemoth this agent talks to. So even a Behemoth that was
 * taken over can only hand out real, newer releases (never its own code).
 *
 * release.json (served by Behemoth at /agent/release.json, made by
 * scripts/sign-agent.js when a release is cut):
 *
 *   { "manifest":  "<a JSON string — signed byte for byte>",
 *     "keyId":     "<first 16 hex of the SHA-256 of the public key>",
 *     "signature": "<base64 Ed25519 signature of 'behemoth-release-v1\n' + manifest>" }
 *
 *   manifest = { "product": "behemoth-agent-node",   (the Go agent: "behemoth-agent-go")
 *                "version": "0.2.0",
 *                "files":   { "agent.js": "<sha256 hex>", "lib/http.js": "…", … } }
 *
 * The manifest is signed as a STRING (never re-serialised), so the Go agent
 * checks exactly the same bytes with its standard library (crypto/ed25519).
 *
 * Trusted keys:
 *   RELEASE_KEYS below — Behemoth's release key(s), built into the agent.
 *   /etc/behemoth-agent/release-keys/*.pub — extra keys (base64 SPKI DER),
 *     for a self-built Behemoth. Root-owned, mode 600 — root on this server
 *     can replace the agent anyway, so this widens nothing.
 * =============================================================================
 */

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { PATHS, fail } = require('./util');

const SIG_PREFIX = 'behemoth-release-v1\n';

/**
 * Behemoth's own release key(s): base64 SPKI DER of an Ed25519 public key.
 * scripts/sign-agent.js keygen prints the line to put here. More than one = a key rotation in progress.
 */
const RELEASE_KEYS = [
  // Behemoth's agent release key (keyId 01a93f16e7cc1aca, made 2026-11-13).
  'MCowBQYDK2VwAyEAtDmCMbziv5HdWLewcouW1dXr6nDqjy6M1KxSe5EpwaQ=',
];

const keyId = (spkiB64) => crypto.createHash('sha256').update(Buffer.from(spkiB64, 'base64')).digest('hex').slice(0, 16);

/** The trusted keys: built in + root-owned extras. → Map keyId → KeyObject */
function trustedKeys() {
  const out = new Map();
  const add = (b64, where) => {
    try {
      const k = crypto.createPublicKey({ key: Buffer.from(String(b64).trim(), 'base64'), format: 'der', type: 'spki' });
      if (k.asymmetricKeyType === 'ed25519') out.set(keyId(String(b64).trim()), k);
    } catch {
      /* a bad key is simply not trusted */ void where;
    }
  };
  for (const k of RELEASE_KEYS) add(k, 'built in');
  const dir = path.join(PATHS.etc, 'release-keys');
  let names = [];
  try {
    names = fs.readdirSync(dir).filter((n) => n.endsWith('.pub'));
  } catch {
    names = [];
  }
  for (const n of names) {
    const f = path.join(dir, n);
    const st = fs.lstatSync(f);
    // Root-owned, nobody else can write it, a real file (not a link).
    if (!st.isFile() || st.uid !== 0 || st.mode & 0o022) continue;
    add(fs.readFileSync(f, 'utf8'), f);
  }
  return out;
}

/** "0.10.2" vs "0.9.9" → 1 / 0 / -1 (numbers only; anything after - or + is ignored). */
function compareVersions(a, b) {
  const pa = String(a).split(/[-+]/)[0].split('.').map((x) => Number(x) || 0);
  const pb = String(b).split(/[-+]/)[0].split('.').map((x) => Number(x) || 0);
  for (let i = 0; i < Math.max(pa.length, pb.length); i += 1) {
    const d = (pa[i] || 0) - (pb[i] || 0);
    if (d) return d > 0 ? 1 : -1;
  }
  return 0;
}

/**
 * Check release.json → the manifest (object). Throws 4xx with a plain reason.
 * `product` = which agent this is ("behemoth-agent-node").
 */
function verify(doc, product) {
  if (!doc || typeof doc.manifest !== 'string' || typeof doc.signature !== 'string') throw fail(502, 'Behemoth sent no signed release.', 'NO_RELEASE');
  const keys = trustedKeys();
  if (!keys.size) throw fail(409, "This agent trusts no release key yet, so it can't update itself — re-run the installer instead.", 'NO_RELEASE_KEY');
  const key = keys.get(String(doc.keyId || ''));
  if (!key) throw fail(403, `That release is signed with a key this agent doesn't trust (${String(doc.keyId || '?').slice(0, 16)}).`, 'UNTRUSTED_KEY');
  let good = false;
  try {
    good = crypto.verify(null, Buffer.from(SIG_PREFIX + doc.manifest, 'utf8'), key, Buffer.from(doc.signature, 'base64'));
  } catch {
    good = false;
  }
  if (!good) throw fail(403, "The release's signature is wrong — refusing to install it.", 'BAD_RELEASE_SIGNATURE');
  let m;
  try {
    m = JSON.parse(doc.manifest);
  } catch {
    throw fail(403, 'The signed manifest is not JSON.', 'BAD_RELEASE');
  }
  if (m.product !== product) throw fail(403, `That release is for ${m.product}, not ${product}.`, 'WRONG_PRODUCT');
  if (!/^\d+\.\d+\.\d+([-+][\w.]+)?$/.test(String(m.version || ''))) throw fail(403, 'The release has no proper version.', 'BAD_RELEASE');
  if (!m.files || typeof m.files !== 'object' || !Object.keys(m.files).length) throw fail(403, 'The release lists no files.', 'BAD_RELEASE');
  for (const [name, sum] of Object.entries(m.files)) {
    // Plain relative paths only — no "..", no absolute paths, no odd characters.
    if (!/^[A-Za-z0-9._-]+(\/[A-Za-z0-9._-]+)*$/.test(name) || name.split('/').includes('..') || !/^[0-9a-f]{64}$/.test(String(sum))) {
      throw fail(403, `The release lists a bad file entry (${name.slice(0, 80)}).`, 'BAD_RELEASE');
    }
  }
  return m;
}

/**
 * Does folder `dir` hold EXACTLY the manifest's files (nothing more, nothing
 * missing, every SHA-256 right, no links)? Throws 403 on the first problem.
 * release.json itself is allowed alongside (it can't sign itself).
 */
function checkFolder(dir, manifest) {
  const seen = new Set();
  const walk = (rel) => {
    for (const ent of fs.readdirSync(path.join(dir, rel), { withFileTypes: true })) {
      const r = rel ? `${rel}/${ent.name}` : ent.name;
      if (ent.isSymbolicLink()) throw fail(403, `The download holds a link (${r}) — refusing it.`, 'BAD_BUNDLE');
      if (ent.isDirectory()) walk(r);
      else if (ent.isFile()) {
        if (r === 'release.json') continue;
        const want = manifest.files[r];
        if (!want) throw fail(403, `The download holds a file the release doesn't list (${r}).`, 'BAD_BUNDLE');
        const got = crypto.createHash('sha256').update(fs.readFileSync(path.join(dir, r))).digest('hex');
        if (got !== want) throw fail(403, `${r} doesn't match the signed release.`, 'BAD_BUNDLE');
        seen.add(r);
      } else throw fail(403, `The download holds something odd (${r}).`, 'BAD_BUNDLE');
    }
  };
  walk('');
  const missing = Object.keys(manifest.files).filter((f) => !seen.has(f));
  if (missing.length) throw fail(403, `The download is missing ${missing.slice(0, 3).join(', ')}.`, 'BAD_BUNDLE');
}

module.exports = { verify, checkFolder, compareVersions, trustedKeys, keyId, SIG_PREFIX, RELEASE_KEYS };
