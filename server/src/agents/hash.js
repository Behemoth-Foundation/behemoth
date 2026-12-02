/**
 * =============================================================================
 * agents/hash.js — Fingerprints of what an agent approved
 * =============================================================================
 * MUST stay identical to agent/lib/allow.js (siteHash / deployHash): the
 * agent stores the fingerprint of what Behemoth sent when it approved it and
 * reports it with every poll; Behemoth compares it with its own copy →
 * "approved" | "changed — approve again" | "not approved".
 *
 *   siteToEntry(site)        what Behemoth sends to approve a site
 *   deployToEntry(site, d)   … a deploy config
 *   hostToEntry(agent)       … "this agent's server is Behemoth's host"
 *                            (Phase 18b — agent-go/host.go; Go agent only)
 *   backupHash(job)          … a Backups job run on that server (Phase 18b)
 *   dockerToEntry(agentId)   … "Vessels may use Docker on that server"
 *                            (Phase 18b — agent-go/docker.go; Go agent only)
 * =============================================================================
 */

const crypto = require('node:crypto');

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

// Nothing in it can change but its kind (the agent's id is the entry's id).
const hostHash = () => h(['host']);
// Vessels on an agent's server (agent-go/docker.go): nothing in it but its kind either.
const dockerHash = () => h(['docker']);
/** The "docker" entry's id on an agent: fixed per agent (not the agent's id — that's the host entry). */
const dockerEntryId = (agentId) => crypto.createHash('sha256').update(`docker:${agentId}`).digest('hex').slice(0, 24);
/**
 * A Backups job approved on an agent (agent-go/backup.go backupHash): what it
 * reads, where it sends it and the key — in a fixed order, so both sides
 * compute the same fingerprint. `p` is the job as the agent stores it.
 */
const backupHash = (p) =>
  h([
    'backup',
    String(p.host || ''),
    String(p.repo?.url || ''),
    Object.entries(p.repo?.env || {})
      .map(([k, v]) => [k, String(v)])
      .sort(),
    (p.repo?.obscure || []).map(String),
    String(p.repo?.password || ''),
    (p.sources?.paths || []).map(String),
    (p.sources?.dumps || []).map((d) => [String(d.name), String(d.uri)]),
    (p.sources?.files || []).map((f) => [String(f.name), String(f.from)]),
    (p.excludes || []).map(String),
    ['hourly', 'daily', 'weekly', 'monthly'].map((k) => Math.round(Number(p.retention?.[k]) || 0)),
  ]);

const dockerToEntry = (agentId) => ({ kind: 'docker', id: dockerEntryId(agentId), name: 'Vessels (Docker)' });

const siteToEntry = (s) => ({
  kind: 'site',
  id: String(s._id || s.id),
  name: s.name,
  root: s.root,
  envFile: s.envFile || '',
  envExample: s.envExample || '',
  logs: (s.logs || []).map((l) => ({ path: l.path, format: l.format })),
  process: { kind: s.process?.kind || 'none', name: s.process?.name || '' },
});

const deployToEntry = (s, d) => ({ kind: 'deploy', id: d.id, siteId: String(s._id || s.id), name: `${s.name} — ${d.name}`, script: d.script, cwd: d.cwd, user: d.user, timeoutMin: d.timeoutMin, env: d.env || {} });

const hostToEntry = (agent) => ({ kind: 'host', id: String(agent._id || agent.id), name: "Behemoth's host" });

module.exports = { siteHash, deployHash, hostHash, dockerHash, dockerEntryId, backupHash, siteToEntry, deployToEntry, hostToEntry, dockerToEntry };
