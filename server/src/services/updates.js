/**
 * =============================================================================
 * services/updates.js — Behemoth updating ITSELF from signed releases
 * =============================================================================
 * Releases are published with scripts/release.sh on the publisher's computer:
 * a GitHub release "v1.4.0" with two files —
 *   behemoth-v1.4.0.tar.gz          the source (git archive of the tag)
 *   behemoth-v1.4.0.tar.gz.minisig  its minisign signature, trusted comment
 *                                   "behemoth v1.4.0"
 *
 *   check()     the releases newer than the one running (+ their notes) —
 *               GitHub API, cached 10 min. BEHEMOTH_UPDATE_REPO ("owner/name")
 *               says where; BEHEMOTH_UPDATE_TOKEN (read-only, for a private
 *               repository) how.
 *   download()  both files into data/updates/ (Behemoth's own user — it's
 *               only a download; nothing is trusted yet)
 *   apply()     → the ROOT ops helper: it checks the signature against the
 *               key fixed at install (/etc/behemoth/release-key.pub), unpacks
 *               the release root-owned and runs ITS deploy.sh --from-dir —
 *               a normal deploy with automatic roll-back. A server code is
 *               needed, like every server action.
 * Behemoth itself never decides a release is genuine — only the root helper
 * does, with a key Behemoth can't change.
 * =============================================================================
 */

const fs = require('node:fs');
const path = require('node:path');
const { Readable } = require('node:stream');
const { pipeline } = require('node:stream/promises');
const config = require('../config/env');
const ops = require('./ops');
const log = require('../utils/logger')('updates');

const httpError = (status, message, code) => Object.assign(new Error(message), { status, code });
const VERSION_RE = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.]+)?$/;
const MAX_BYTES = 300 * 1024 * 1024;
const stagingDir = () => path.resolve(config.installRoot, 'server', 'data', 'updates');

/** "1.10.0" > "1.9.2"; "1.2.0" > "1.2.0-rc.1". */
function cmpVersion(a, b) {
  const pa = String(a).split(/[.-]/).map((x) => (/^\d+$/.test(x) ? Number(x) : x));
  const pb = String(b).split(/[.-]/).map((x) => (/^\d+$/.test(x) ? Number(x) : x));
  for (let i = 0; i < 3; i += 1) if (pa[i] !== pb[i]) return pa[i] > pb[i] ? 1 : -1;
  if (pa.length !== pb.length) return pa.length < pb.length ? 1 : -1;
  return 0;
}

/** The version running now (the release's server/package.json). */
function currentVersion() {
  try {
    return JSON.parse(fs.readFileSync(path.join(config.installRoot, 'server', 'package.json'), 'utf8')).version || '0.0.0';
  } catch {
    return '0.0.0';
  }
}

const gh = (url, { accept = 'application/vnd.github+json' } = {}) =>
  fetch(url, {
    headers: {
      Accept: accept,
      'X-GitHub-Api-Version': '2022-11-28',
      'User-Agent': 'Behemoth-Updates/1.0',
      // Only sent to api.github.com — fetch drops it on the redirect to the
      // file host when an asset is downloaded.
      ...(config.updates.token ? { Authorization: `Bearer ${config.updates.token}` } : {}),
    },
    signal: AbortSignal.timeout(accept === 'application/octet-stream' ? 600_000 : 15_000),
  });

let cache = null; // { at, releases }

/** The repository's releases (published, not drafts), newest first. */
async function releases({ refresh = false } = {}) {
  if (!config.updates.repo) throw httpError(409, 'Updates are not set up — set BEHEMOTH_UPDATE_REPO (and BEHEMOTH_UPDATE_TOKEN for a private repository) in the Environment Manager.', 'NOT_CONFIGURED');
  if (!refresh && cache && Date.now() - cache.at < 10 * 60_000) return cache.releases;
  const res = await gh(`https://api.github.com/repos/${config.updates.repo}/releases?per_page=30`);
  if (res.status === 401 || res.status === 403) throw httpError(502, 'GitHub refused the update token (BEHEMOTH_UPDATE_TOKEN) — it needs read access to the repository\'s contents.');
  if (res.status === 404) {
    // GitHub answers 404 (not 401) for a private repository without a token.
    throw httpError(502, config.updates.token ? `GitHub has no repository "${config.updates.repo}" that this token can see.` : `GitHub has no public repository "${config.updates.repo}" — for a private one, set BEHEMOTH_UPDATE_TOKEN (read-only).`);
  }
  if (!res.ok) throw httpError(502, `GitHub answered ${res.status}.`);
  const list = (await res.json())
    .filter((r) => !r.draft)
    .map((r) => {
      const version = String(r.tag_name || '').replace(/^v/, '');
      const file = `behemoth-v${version}.tar.gz`;
      const tarball = (r.assets || []).find((a) => a.name === file);
      const sig = (r.assets || []).find((a) => a.name === `${file}.minisig`);
      return { version, name: r.name || r.tag_name, notes: String(r.body || '').slice(0, 20_000), publishedAt: r.published_at, prerelease: Boolean(r.prerelease), url: r.html_url, signed: Boolean(tarball && sig), size: tarball?.size || null, assets: { tarball: tarball?.url || null, sig: sig?.url || null } };
    })
    .filter((r) => VERSION_RE.test(r.version))
    .sort((a, b) => cmpVersion(b.version, a.version));
  cache = { at: Date.now(), releases: list };
  return list;
}

/** What the Deploy app shows: the running version, newer releases, the trusted key. */
async function check({ refresh = false } = {}) {
  const current = currentVersion();
  let key = null;
  if (ops.helperUp()) key = await ops.helper('GET', '/release-key').catch(() => null);
  const base = { configured: Boolean(config.updates.repo), repo: config.updates.repo || null, current, key };
  if (!config.updates.repo) return base;
  try {
    const list = await releases({ refresh });
    const newer = list.filter((r) => cmpVersion(r.version, current) > 0 && (config.updates.prereleases || !r.prerelease));
    return { ...base, checkedAt: new Date(cache.at), newer: newer.map(({ assets, ...r }) => r), latest: list[0]?.version || null };
  } catch (err) {
    return { ...base, error: err.message };
  }
}

/** Stream one asset to a file (size-limited; .part, then renamed). */
async function fetchAsset(url, dest) {
  const res = await gh(url, { accept: 'application/octet-stream' });
  if (!res.ok || !res.body) throw httpError(502, `Download failed (HTTP ${res.status}).`);
  const len = Number(res.headers.get('content-length'));
  if (len > MAX_BYTES) throw httpError(400, 'That release file is unexpectedly big.');
  const tmp = `${dest}.part`;
  let seen = 0;
  const limit = new (require('node:stream').Transform)({
    transform(chunk, _enc, cb) {
      seen += chunk.length;
      if (seen > MAX_BYTES) return cb(httpError(400, 'That release file is unexpectedly big.'));
      return cb(null, chunk);
    },
  });
  await pipeline(Readable.fromWeb(res.body), limit, fs.createWriteStream(tmp, { mode: 0o640 }));
  fs.renameSync(tmp, dest);
}

/** Download a release's two files (once — kept until the next update). */
async function download(version) {
  if (!VERSION_RE.test(String(version))) throw httpError(400, 'A version looks like 1.4.0.');
  const r = (await releases()).find((x) => x.version === version);
  if (!r) throw httpError(404, `There's no release ${version}.`);
  if (!r.signed) throw httpError(409, `Release ${version} has no signature file — it can't be installed (publish it with scripts/release.sh).`, 'UNSIGNED');
  const dir = stagingDir();
  fs.mkdirSync(dir, { recursive: true, mode: 0o750 });
  const file = path.join(dir, `behemoth-v${version}.tar.gz`);
  log.info(`downloading ${version}`);
  await fetchAsset(r.assets.tarball, file);
  await fetchAsset(r.assets.sig, `${file}.minisig`);
  // Older downloads aren't needed any more.
  for (const f of fs.readdirSync(dir)) if (!f.startsWith(`behemoth-v${version}.`)) fs.rmSync(path.join(dir, f), { force: true });
  return { version, file };
}

/** Download (if needed) + hand it to the root helper. A server code is needed. */
async function apply({ code, version, by }) {
  const current = currentVersion();
  if (cmpVersion(version, current) <= 0) throw httpError(409, `${version} isn't newer than the running ${current}.`);
  await download(version);
  const r = await ops.helper('POST', '/self-update', { json: { code, version }, user: by });
  return ops.record('self-update', r.unit, by, { job: `Behemoth ${current} → ${version}`, ref: `v${version}`, signer: r.signer });
}

module.exports = { check, download, apply, cmpVersion, currentVersion };
