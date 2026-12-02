/**
 * =============================================================================
 * soc/vuln/osv.js — Known-vulnerability look-ups at OSV.dev (Google, free)
 * =============================================================================
 * API (https://google.github.io/osv.dev/api/), no key needed:
 *   POST /v1/querybatch  { queries: [{ package: { name, ecosystem }, version }] }
 *        → { results: [{ vulns: [{ id, modified }], next_page_token? }] }
 *        same order as the queries; ids only. A query with more than ~1,000
 *        hits (or a batch with more than ~3,000) is paged: send that query
 *        again with page_token.
 *   GET  /v1/vulns/{id}  the full record (OSV schema):
 *        summary, details, aliases (CVE-…), severity[] (CVSS_V3 / CVSS_V4
 *        vectors, or type "Ubuntu" = Ubuntu's priority), affected[] (per
 *        package + ecosystem: ranges[].events introduced / fixed),
 *        database_specific.severity (GitHub advisories: LOW / MODERATE /
 *        HIGH / CRITICAL), references[].
 *
 * Ecosystems we ask about: "npm" and "Ubuntu:24.04:LTS" (source packages).
 *
 * What we send to OSV.dev: package NAMES and VERSIONS only — never paths,
 * hostnames, keys or anything from .env.
 *
 * Full records are cached in socVulnDb by id and only fetched again when
 * OSV's "modified" time changes (a scan of ~1,500 packages then costs one or
 * two batch calls instead of hundreds of look-ups).
 * =============================================================================
 */

const config = require('../../config/env');
const store = require('../store');
const log = require('../../utils/logger')('vuln');

const BATCH = 500; // queries per querybatch call (OSV states no hard limit; keep requests modest)
const PARALLEL = 8; // full-record downloads at once

/** POST/GET to OSV with a timeout; throws a plain message on failure. */
async function osv(method, path, body) {
  let res;
  try {
    res = await fetch(`${config.vuln.osvUrl}${path}`, {
      method,
      headers: { Accept: 'application/json', ...(body ? { 'Content-Type': 'application/json' } : {}) },
      body: body ? JSON.stringify(body) : undefined,
      signal: AbortSignal.timeout(60_000),
    });
  } catch (err) {
    throw new Error(`Couldn't reach OSV.dev (${err.name === 'TimeoutError' ? 'timed out' : err.message})`);
  }
  if (!res.ok) throw new Error(`OSV.dev answered HTTP ${res.status} for ${path}`);
  return res.json();
}

/**
 * Which vulnerabilities affect each package version?
 * @param {{ name: string, ecosystem: string, version: string }[]} pkgs
 * @param {{ paging?: boolean }} [opts] - paging false = stop at OSV's first
 *   page (~1,000) per package: used for the Linux kernel, where we only
 *   need a count (see packages.js)
 * @returns {Promise<{ id: string, modified: string }[][]>} same order as pkgs
 */
async function queryBatch(pkgs, { paging = true } = {}) {
  const out = pkgs.map(() => []);
  for (let start = 0; start < pkgs.length; start += BATCH) {
    // Indexes (into pkgs) still to ask about, with their page tokens.
    let pending = pkgs.slice(start, start + BATCH).map((_, i) => ({ i: start + i, token: undefined }));
    while (pending.length) {
      const r = await osv('POST', '/v1/querybatch', {
        queries: pending.map(({ i, token }) => ({
          package: { name: pkgs[i].name, ecosystem: pkgs[i].ecosystem },
          version: pkgs[i].version,
          ...(token ? { page_token: token } : {}),
        })),
      });
      const next = [];
      (r.results || []).forEach((res, k) => {
        const { i } = pending[k];
        out[i].push(...(res.vulns || []));
        if (res.next_page_token && paging) next.push({ i, token: res.next_page_token });
      });
      pending = next;
    }
  }
  return out;
}

// -----------------------------------------------------------------------------
// Severity
// -----------------------------------------------------------------------------
const GHSA_SEV = { LOW: 'low', MODERATE: 'medium', MEDIUM: 'medium', HIGH: 'high', CRITICAL: 'critical' };
const UBUNTU_SEV = { negligible: 'info', untriaged: 'medium', low: 'low', medium: 'medium', high: 'high', critical: 'critical' };

/**
 * CVSS 3.x base score from its vector ("CVSS:3.1/AV:N/AC:L/…") — the
 * FIRST.org formula (https://www.first.org/cvss/v3.1/specification-document
 * section 7). Used when a record only has a vector, no severity word.
 */
function cvss3Score(vector) {
  const m = Object.fromEntries(
    String(vector)
      .split('/')
      .slice(1)
      .map((p) => p.split(':')),
  );
  const W = {
    AV: { N: 0.85, A: 0.62, L: 0.55, P: 0.2 },
    AC: { L: 0.77, H: 0.44 },
    UI: { N: 0.85, R: 0.62 },
    CIA: { H: 0.56, L: 0.22, N: 0 },
  };
  const changed = m.S === 'C';
  const PR = { N: 0.85, L: changed ? 0.68 : 0.62, H: changed ? 0.5 : 0.27 }[m.PR];
  const parts = [W.AV[m.AV], W.AC[m.AC], PR, W.UI[m.UI], W.CIA[m.C], W.CIA[m.I], W.CIA[m.A]];
  if (parts.some((x) => x === undefined)) return null;
  const [av, ac, pr, ui, c, i, a] = parts;
  const iss = 1 - (1 - c) * (1 - i) * (1 - a);
  const impact = changed ? 7.52 * (iss - 0.029) - 3.25 * (iss - 0.02) ** 15 : 6.42 * iss;
  if (impact <= 0) return 0;
  const exploit = 8.22 * av * ac * pr * ui;
  // "Round up" to one decimal, as the spec defines it.
  const roundUp = (x) => Math.ceil(Math.round(x * 100000) / 10000) / 10;
  return roundUp(Math.min(changed ? 1.08 * (impact + exploit) : impact + exploit, 10));
}

const scoreToSev = (s) => (s == null ? null : s >= 9 ? 'critical' : s >= 7 ? 'high' : s >= 4 ? 'medium' : s > 0 ? 'low' : 'info');

/** One record → { severity, score }. */
function severityOf(v) {
  // Known-malicious npm packages (OSV "MAL-" ids) are always critical.
  if (/^MAL-/.test(v.id)) return { severity: 'critical', score: null };
  const all = [...(v.severity || []), ...(v.affected || []).flatMap((a) => a.severity || [])];
  const v3 = all.find((s) => s.type === 'CVSS_V3');
  const score = v3 ? cvss3Score(v3.score) : null;
  const ghsa = GHSA_SEV[String(v.database_specific?.severity || '').toUpperCase()];
  if (ghsa) return { severity: ghsa, score };
  const ubuntu = all.find((s) => s.type === 'Ubuntu');
  if (ubuntu && UBUNTU_SEV[String(ubuntu.score).toLowerCase()]) return { severity: UBUNTU_SEV[String(ubuntu.score).toLowerCase()], score };
  return { severity: scoreToSev(score) || 'medium', score };
}

/** The versions that fix it, for this package in this ecosystem. */
function fixedVersions(v, name, ecosystem) {
  const fixed = new Set();
  for (const a of v.affected || []) {
    // Full OSV records nest { package: { name, ecosystem } }; our cached
    // slim() copies keep name / ecosystem flat — accept both.
    const pkg = a.package || a;
    if (pkg.name !== name || pkg.ecosystem !== ecosystem) continue;
    for (const r of a.ranges || []) for (const e of r.events || []) if (e.fixed) fixed.add(e.fixed);
  }
  return [...fixed];
}

/**
 * A full record → what we keep (small: shown in the findings list).
 * Only the `affected` entries of the ecosystems we scan are kept — an Ubuntu
 * record lists every release since 14.04 (with long version lists), which
 * made thousands of records too big to hold at once.
 */
function slim(v, ecosystems) {
  const firstLine = String(v.details || '')
    .split('\n')
    .find((l) => l.trim());
  return {
    id: v.id,
    aliases: (v.aliases || []).slice(0, 10),
    summary: String(v.summary || firstLine || v.id).slice(0, 300),
    details: String(v.details || '').slice(0, 2000),
    ...severityOf(v),
    published: v.published || null,
    modified: v.modified || null,
    withdrawn: v.withdrawn || null,
    references: (v.references || []).slice(0, 8).map((r) => ({ type: r.type, url: r.url })),
    affected: (v.affected || []).filter((a) => !ecosystems || ecosystems.includes(a.package?.ecosystem)).map((a) => ({ name: a.package?.name, ecosystem: a.package?.ecosystem, ranges: a.ranges || [] })),
  };
}

/**
 * Full records for these ids (cached in socVulnDb; refreshed when OSV's
 * "modified" changes).
 * @param {{ id: string, modified: string }[]} refs
 * @param {{ ecosystems?: string[] }} [opts] - keep only these ecosystems' affected entries
 * @returns {Promise<Map<string, object>>} id → slim record
 */
async function records(refs, { ecosystems } = {}) {
  const want = new Map(refs.map((r) => [r.id, r.modified]));
  const ids = [...want.keys()];
  const have = await store
    .vulnDb()
    .find({ _id: { $in: ids } })
    .toArray();
  // Records cached before the ecosystem filter existed are trimmed the same way.
  const trim = (data) => (ecosystems && data?.affected ? { ...data, affected: data.affected.filter((a) => ecosystems.includes(a.ecosystem)) } : data);
  const out = new Map(have.map((d) => [d._id, trim(d.data)]));
  const missing = ids.filter((id) => !out.has(id) || (want.get(id) && out.get(id).modified !== want.get(id)));

  let failed = 0;
  for (let k = 0; k < missing.length; k += PARALLEL) {
    await Promise.all(
      missing.slice(k, k + PARALLEL).map(async (id) => {
        try {
          const data = slim(await osv('GET', `/v1/vulns/${encodeURIComponent(id)}`), ecosystems);
          out.set(id, data);
          await store.vulnDb().updateOne({ _id: id }, { $set: { data, fetchedAt: new Date() } }, { upsert: true });
        } catch (err) {
          failed += 1;
          if (failed <= 3) log.warn(`OSV record ${id}: ${err.message}`);
        }
      }),
    );
  }
  return out;
}

module.exports = { queryBatch, records, fixedVersions, cvss3Score, severityOf };
