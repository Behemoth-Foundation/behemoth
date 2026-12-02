/**
 * =============================================================================
 * soc/vuln/packages.js — Known vulnerabilities in installed software (OSV)
 * =============================================================================
 *   npm()     every package in the lockfiles VULN_SCAN_LOCKFILES (relative
 *             to BEHEMOTH_ROOT — Behemoth's server + client by default — or
 *             absolute) — what `npm ci` installs, transitive packages
 *             included. Dev-only packages are marked (client dev tools never
 *             run on the server; build tools do run during deploy).
 *             + every LOCAL site's <root>/package-lock.json (Sites app) —
 *             its project is "site:<name>", so the Updates app can offer
 *             `npm audit fix` for exactly that site.
 *   ubuntu()  every installed Ubuntu package, by SOURCE package (that's how
 *             Ubuntu's OSV records are filed): `dpkg-query -W`, against the
 *             ecosystem "Ubuntu:<release>:LTS" from /etc/os-release. Linux only.
 *             The LINUX KERNEL is summarised: one finding per installed kernel
 *             ("1000+ known CVEs") instead of one per CVE. Each kernel version
 *             matches thousands of CVEs; fetching them all made Behemoth
 *             pass PM2's 200 MB limit and restart mid-scan (2026-11-02). They
 *             are only ever fixed one way — Ubuntu's next kernel + a reboot —
 *             so the summary says whether that update is waiting.
 *
 * Each returns { ok, note, findings: [...] } — a finding per
 * (package@version, vulnerability). Findings carry a stable key so the next
 * scan can tell "still there" from "fixed" (soc/vuln/index.js).
 * =============================================================================
 */

const fs = require('node:fs');
const path = require('node:path');
const { execFile } = require('node:child_process');
const config = require('../../config/env');
const os = require('node:os');
const osv = require('./osv');
const security = require('../../services/security');

/** Ubuntu kernel source packages (linux, linux-signed, linux-meta, linux-hwe-…, cloud kernels). */
const KERNEL = /^linux(-(signed|meta|hwe|aws|azure|gcp|oem|lowlatency|kvm|oracle|ibm|nvidia|raspi|realtime|do)[\w.+-]*)?$/;

const isLinux = process.platform === 'linux';

// -----------------------------------------------------------------------------
// npm lockfiles
// -----------------------------------------------------------------------------
/**
 * package-lock.json → [{ name, version, dev }].
 * v2 / v3 lockfiles: "packages" keyed by install path ("node_modules/a",
 * "node_modules/a/node_modules/b"); v1: nested "dependencies".
 */
function readLock(file) {
  const lock = JSON.parse(fs.readFileSync(file, 'utf8'));
  const out = [];
  if (lock.packages) {
    for (const [key, p] of Object.entries(lock.packages)) {
      if (!key || p.link || !p.version) continue; // "" = the project itself; links = workspaces
      const name = p.name || key.slice(key.lastIndexOf('node_modules/') + 'node_modules/'.length);
      out.push({ name, version: p.version, dev: Boolean(p.dev || p.devOptional) });
    }
  } else if (lock.dependencies) {
    const walk = (deps) => {
      for (const [name, p] of Object.entries(deps || {})) {
        if (p.version && !/^(file|link|git)/.test(p.version)) out.push({ name, version: p.version, dev: Boolean(p.dev) });
        walk(p.dependencies);
      }
    };
    walk(lock.dependencies);
  }
  return out;
}

async function npm() {
  // name@version → { name, version, projects: Set, dev (only if dev everywhere) }
  const pkgs = new Map();
  const read = [];
  const problems = [];
  // Behemoth's own lockfiles + each local site's (a missing one is fine).
  const targets = config.vuln.lockfiles.map((rel) => ({ rel, file: path.resolve(config.installRoot, rel), project: path.dirname(rel) || '.' }));
  try {
    const sites = await require('../../config/db').getClient().db().collection('sites').find({ location: { $ne: 'agent' } }, { projection: { name: 1, root: 1 } }).toArray();
    for (const s of sites) {
      const file = path.join(s.root, 'package-lock.json');
      if (fs.existsSync(file)) targets.push({ rel: file, file, project: `site:${s.name}` });
    }
  } catch {
    /* no database yet — Behemoth's own lockfiles only */
  }
  for (const { rel, file, project } of targets) {
    let list;
    try {
      list = readLock(file);
    } catch (err) {
      problems.push(`${rel}: ${err.code === 'ENOENT' ? 'not found' : err.message}`);
      continue;
    }
    read.push(rel);
    for (const p of list) {
      const k = `${p.name}@${p.version}`;
      const e = pkgs.get(k) || { name: p.name, version: p.version, projects: new Set(), dev: true };
      e.projects.add(project);
      e.dev = e.dev && p.dev;
      pkgs.set(k, e);
    }
  }
  if (!read.length) return { ok: false, note: `No lockfile could be read (${problems.join('; ')})`, findings: [] };

  const list = [...pkgs.values()];
  const hits = await osv.queryBatch(list.map((p) => ({ name: p.name, version: p.version, ecosystem: 'npm' })));
  const recs = await osv.records(hits.flat(), { ecosystems: ['npm'] });
  const findings = [];
  list.forEach((p, i) => {
    for (const ref of hits[i]) {
      const v = recs.get(ref.id);
      if (v?.withdrawn) continue;
      findings.push({
        key: `npm|${p.name}@${p.version}|${ref.id}`,
        category: 'npm',
        package: p.name,
        version: p.version,
        where: [...p.projects].sort(),
        dev: p.dev,
        vulnId: ref.id,
        aliases: v?.aliases || [],
        severity: v?.severity || 'medium',
        score: v?.score ?? null,
        title: `${p.name}@${p.version}: ${v?.summary || ref.id}`,
        fixedIn: v ? osv.fixedVersions({ affected: v.affected }, p.name, 'npm') : [],
        fix: null, // filled below
        details: v?.details || '',
        references: v?.references || [],
      });
    }
  });
  for (const f of findings) {
    f.fix = f.fixedIn.length ? `Upgrade ${f.package} to ${f.fixedIn.join(' or ')} (in ${f.where.join(', ')}: npm update / npm audit fix, or a newer parent package)` : 'No fixed version published yet — replace the package or accept the risk.';
  }
  return {
    ok: true,
    note: `${list.length.toLocaleString()} packages in ${read.length} lockfile(s)${problems.length ? ` — skipped: ${problems.join('; ')}` : ''}`,
    findings,
  };
}

// -----------------------------------------------------------------------------
// Ubuntu packages
// -----------------------------------------------------------------------------
function run(cmd, args) {
  return new Promise((resolve) => {
    execFile(cmd, args, { timeout: 60_000, maxBuffer: 32 * 1024 * 1024, env: { PATH: process.env.PATH, LANG: 'C' } }, (err, stdout, stderr) => resolve({ ok: !err, stdout: String(stdout || ''), stderr: String(stderr || err?.message || '') }));
  });
}

/** "/etc/os-release" → "Ubuntu:24.04:LTS" (or null when not Ubuntu). */
function ubuntuEcosystem() {
  let text = '';
  try {
    text = fs.readFileSync('/etc/os-release', 'utf8');
  } catch {
    return null;
  }
  const get = (k) => (text.match(new RegExp(`^${k}="?([^"\\n]*)"?`, 'm')) || [])[1] || '';
  if (get('ID') !== 'ubuntu') return null;
  return `Ubuntu:${get('VERSION_ID')}${/LTS/.test(get('VERSION')) ? ':LTS' : ''}`;
}

async function ubuntu() {
  if (!isLinux) return { ok: false, unavailable: true, note: 'Ubuntu packages are scanned on a Linux (Ubuntu) server only.', findings: [] };
  const eco = ubuntuEcosystem();
  if (!eco) return { ok: false, unavailable: true, note: 'Not an Ubuntu server — operating-system packages skipped.', findings: [] };
  // Installed packages only ("ii"), grouped by source package.
  const r = await run('dpkg-query', ['-W', '-f', '${db:Status-Abbrev}\t${source:Package}\t${source:Version}\t${Package}\n']);
  if (!r.ok) return { ok: false, note: `dpkg-query failed: ${r.stderr.trim().slice(0, 200)}`, findings: [] };
  const src = new Map(); // "openssl@3.0.13-0ubuntu3.5" → { name, version, binaries: [] }
  for (const line of r.stdout.split('\n')) {
    const [status, name, version, bin] = line.split('\t');
    if (!status?.startsWith('ii') || !name || !version) continue;
    const k = `${name}@${version}`;
    const e = src.get(k) || { name, version, binaries: [] };
    e.binaries.push(bin);
    src.set(k, e);
  }
  const all = [...src.values()];
  const kernels = all.filter((p) => KERNEL.test(p.name));
  const list = all.filter((p) => !KERNEL.test(p.name));
  const findings = await kernelSummaries(kernels, eco);

  const hits = await osv.queryBatch(list.map((p) => ({ name: p.name, version: p.version, ecosystem: eco })));
  const recs = await osv.records(hits.flat(), { ecosystems: [eco] });
  list.forEach((p, i) => {
    for (const ref of hits[i]) {
      const v = recs.get(ref.id);
      if (v?.withdrawn) continue;
      const fixedIn = v ? osv.fixedVersions({ affected: v.affected }, p.name, eco) : [];
      findings.push({
        key: `os|${p.name}@${p.version}|${ref.id}`,
        category: 'os',
        package: p.name,
        version: p.version,
        where: p.binaries.slice(0, 20),
        dev: false,
        vulnId: ref.id,
        aliases: v?.aliases || [],
        severity: v?.severity || 'medium',
        score: v?.score ?? null,
        title: `${p.name} ${p.version}: ${v?.summary || ref.id}`,
        fixedIn,
        fix: fixedIn.length ? `Fixed in ${fixedIn.join(' / ')} — install updates (sudo apt update && sudo apt upgrade), then reboot if asked.` : 'Ubuntu has not released a fix yet (or decided not to) — watch for updates, or accept the risk.',
        details: (v?.details || '').slice(0, 1500),
        references: v?.references || [],
      });
    }
  });
  return { ok: true, note: `${all.length.toLocaleString()} source packages (${eco}; ${kernels.length} kernel package(s) summarised)`, findings };
}

/**
 * One finding per installed kernel source package: how many CVEs OSV lists
 * (first page only — "1000+"), whether it's the RUNNING kernel, and whether
 * Ubuntu has a security kernel update waiting (apt). No full records.
 */
async function kernelSummaries(kernels, eco) {
  if (!kernels.length) return [];
  const hits = await osv.queryBatch(
    kernels.map((p) => ({ name: p.name, version: p.version, ecosystem: eco })),
    { paging: false },
  );
  const running = os.release(); // e.g. 6.8.0-48-generic
  const upd = await security.updates().catch(() => ({ available: false }));
  const kernelUpdate = upd.available ? upd.packages.filter((x) => x.security && /^linux-(image|modules|headers|generic|virtual|signed|meta)/.test(x.name)) : [];
  return kernels.flatMap((p, i) => {
    const n = hits[i].length;
    if (!n) return []; // linux-meta / linux-signed wrappers: no CVEs of their own
    const isRunning = p.binaries.some((b) => b === `linux-image-${running}` || b === `linux-modules-${running}` || b.endsWith(running));
    const meta = !p.binaries.some((b) => /^linux-(image|modules)-\d/.test(b)); // linux-meta / linux-signed wrappers
    let severity = 'low';
    let fix = 'Nothing to install yet — Ubuntu fixes kernel CVEs by shipping a newer kernel. Keep security updates on and reboot when Ubuntu asks.';
    if (kernelUpdate.length) {
      severity = 'high';
      fix = `A security kernel update is waiting (${kernelUpdate.slice(0, 3).map((x) => `${x.name} ${x.to}`).join(', ')}) — Deploy center → System: install security updates, then reboot.`;
    } else if (!isRunning && !meta) {
      severity = 'info';
      fix = `An older kernel kept as a fallback — not running (this server runs ${running}). sudo apt autoremove removes it.`;
    }
    return {
      key: `os|${p.name}@${p.version}|kernel-summary`,
      category: 'os',
      package: p.name,
      version: p.version,
      where: p.binaries.slice(0, 20),
      dev: false,
      vulnId: null,
      aliases: [],
      severity,
      score: null,
      title: `${p.name} ${p.version}${isRunning ? ' (running kernel)' : meta ? '' : ' (not running)'}: ${n}${n >= 1000 ? '+' : ''} known kernel CVEs (summarised)`,
      fixedIn: [],
      fix,
      details: `OSV.dev lists ${n}${n >= 1000 ? ' or more' : ''} CVEs for this kernel version. Kernel CVEs are summarised instead of listed one by one — they are fixed together by Ubuntu's kernel updates. First IDs: ${hits[i]
        .slice(0, 40)
        .map((x) => x.id)
        .join(', ')}`,
      references: [{ type: 'WEB', url: `https://ubuntu.com/security/cves?package=${encodeURIComponent(p.name)}` }],
    };
  }).flat();
}

module.exports = { npm, ubuntu, readLock, ubuntuEcosystem };
