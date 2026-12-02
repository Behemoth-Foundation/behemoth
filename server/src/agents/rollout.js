/**
 * =============================================================================
 * agents/rollout.js — Update agents to the signed release Behemoth carries
 * =============================================================================
 *   offered()          the signed releases this Behemoth carries:
 *                        node → <install>/agent/release.json
 *                        go   → <install>/agent-go/dist/<os>-<arch>/release.json
 *                      (signed by scripts/sign-agent.js) — each agent gets
 *                      the one for its flavor + platform (offeredFor)
 *   start(ids, by)     a ROLLING update: one agent at a time; each must come
 *                      back on the new version (or report "rolled back")
 *                      before the next one starts. The first failure stops
 *                      the roll — the rest keep their working version.
 *   get(id) / latest() the roll's progress (kept in memory; the outcome is
 *                      audited and announced on the bus for Notifications)
 *
 * Behemoth only ASKS ("agent.update"). The agent fetches release.json +
 * the bundle itself and installs it only if the release key built into the
 * agent signed it (agent/lib/release.js) — Behemoth can't sign anything.
 * =============================================================================
 */

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const agents = require('./index');
const config = require('../config/env');
const log = require('../utils/logger')('agents');

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const httpError = (status, message, code) => Object.assign(new Error(message), { status, code });

/** Where release.json lives (tests point this elsewhere). */
let releaseFile = path.join(config.installRoot, 'agent', 'release.json');
const setReleaseFile = (f) => {
  releaseFile = f;
};

let goDist = path.join(config.installRoot, 'agent-go', 'dist');
const setGoDist = (d) => {
  goDist = d;
};
const GO_TARGETS = ['linux-amd64', 'linux-arm64', 'darwin-amd64', 'darwin-arm64'];

/** One release.json → { version, product, keyId } | null. */
function readRelease(file) {
  try {
    const doc = JSON.parse(fs.readFileSync(file, 'utf8'));
    const m = JSON.parse(doc.manifest);
    return { version: String(m.version), product: String(m.product), keyId: String(doc.keyId || '') };
  } catch {
    return null;
  }
}

/** Every signed release this Behemoth hands out → { node, go: { 'linux-amd64': … } }. */
function offered() {
  const go = {};
  for (const t of GO_TARGETS) {
    const r = readRelease(path.join(goDist, t, 'release.json'));
    if (r) go[t] = r;
  }
  return { node: readRelease(releaseFile), go };
}

/**
 * The release for one agent → { version, …, flavor } | null. A Go agent gets
 * the Go build for its platform. A Node agent that reports its platform
 * (0.2.0+) is SWITCHED to the Go agent when this Behemoth carries a signed
 * Go build for it (one "Update" press — agent/lib/update.js); otherwise it
 * gets the Node release.
 */
function offeredFor(a) {
  const o = offered();
  if (a?.flavor === 'go') return o.go[a.platform] ? { ...o.go[a.platform], flavor: 'go' } : null;
  if (a?.platform && o.go[a.platform]) return { ...o.go[a.platform], flavor: 'go', switch: true };
  return o.node ? { ...o.node, flavor: 'node' } : null;
}

/** "0.10.2" vs "0.9.9" → 1 / 0 / -1 (as the agents compare). */
function cmp(a, b) {
  const pa = String(a || '').split(/[-+]/)[0].split('.').map((x) => Number(x) || 0);
  const pb = String(b || '').split(/[-+]/)[0].split('.').map((x) => Number(x) || 0);
  for (let i = 0; i < Math.max(pa.length, pb.length); i += 1) {
    const d = (pa[i] || 0) - (pb[i] || 0);
    if (d) return d > 0 ? 1 : -1;
  }
  return 0;
}

const rolls = new Map(); // id → roll
let current = null; // the running roll's id

/** How long one agent gets to come back on the new version. */
let comeBackMs = 120_000;
const setComeBackMs = (ms) => {
  comeBackMs = ms;
};

async function oneAgent(roll, step) {
  step.status = 'updating';
  step.startedAt = new Date();
  const before = await agents.get(step.id);
  try {
    // The agent downloads + checks + swaps, then replies and restarts.
    await agents.send(step.id, 'agent.update', { version: step.to, ...(step.toFlavor === 'go' && step.flavor !== 'go' ? { flavor: 'go' } : {}) }, { by: roll.by, timeoutMs: 180_000 });
  } catch (err) {
    step.status = err.code === 'UP_TO_DATE' ? 'skipped' : 'failed';
    step.error = err.message;
    return step.status !== 'failed';
  }
  // Wait for it to come back on the new version — or report a rollback.
  const until = Date.now() + comeBackMs;
  while (Date.now() < until) {
    await sleep(1000);
    const a = await agents.get(step.id);
    if (a?.online && a.version === step.to && (a.flavor || 'node') === step.toFlavor) {
      step.status = 'updated';
      step.finishedAt = new Date();
      return true;
    }
    if (a?.lastUpdate?.status === 'rolled-back' && a.lastUpdate.to === step.to && a.lastUpdate.at !== before?.lastUpdate?.at) {
      step.status = 'rolled-back';
      step.error = a.lastUpdate.reason || 'The new version failed; the agent went back to the old one.';
      return false;
    }
  }
  step.status = 'failed';
  step.error = `It didn't come back on ${step.to} within ${Math.round(comeBackMs / 1000)} s (its watchdog rolls back after 60 s).`;
  return false;
}

async function go(roll) {
  for (const step of roll.steps) {
    const good = await oneAgent(roll, step);
    if (!good) {
      for (const s of roll.steps) if (s.status === 'waiting') s.status = 'not started';
      break;
    }
  }
  roll.finishedAt = new Date();
  roll.status = roll.steps.every((s) => s.status === 'updated' || s.status === 'skipped') ? 'success' : 'failed';
  current = null;
  const summary = roll.steps.map((s) => `${s.name}: ${s.status}`).join(', ');
  log.info(`agent update to ${roll.version} by ${roll.by}: ${roll.status} (${summary})`);
  require('../utils/audit').event('console.agent.updated', null, { srcuser: roll.by, target: roll.version, message: summary });
  require('../soc/bus').publish('ops.run.done', { runId: roll.id, kind: 'agent-update', job: `Agents → ${roll.version}`, status: roll.status, by: roll.by });
}

/** Start a rolling update of `ids` (in that order) → the roll. */
async function start(ids, by) {
  if (current) throw httpError(409, 'An agent update is already rolling.', 'ROLL_RUNNING');
  const list = [...new Set((Array.isArray(ids) ? ids : []).map(String))].slice(0, 200);
  if (!list.length) throw httpError(400, 'Pick at least one agent.');
  const steps = [];
  for (const id of list) {
    const a = await agents.get(id);
    if (!a) throw httpError(404, `No agent ${id}.`);
    const rel = offeredFor(a);
    if (!rel) throw httpError(409, `This Behemoth carries no signed release for ${a.name} (${a.flavor === 'go' ? `Go agent, ${a.platform || 'unknown platform'}` : 'Node agent'}).`, 'NO_RELEASE');
    // A switch (Node → Go) may keep the version number; an update must be newer.
    if (cmp(rel.version, a.version) < (rel.switch ? 0 : 1)) throw httpError(409, `${a.name} already runs ${a.version}.`, 'UP_TO_DATE');
    steps.push({ id, name: a.name, from: a.version, to: rel.version, flavor: a.flavor || 'node', toFlavor: rel.flavor, status: 'waiting' });
  }
  const tos = [...new Set(steps.map((x) => x.to))];
  const roll = { id: crypto.randomBytes(8).toString('hex'), version: tos.join(' / '), by, startedAt: new Date(), status: 'running', steps };
  rolls.set(roll.id, roll);
  current = roll.id;
  go(roll).catch((err) => {
    roll.status = 'failed';
    roll.error = err.message;
    current = null;
  });
  return roll;
}

const get = (id) => rolls.get(String(id)) || null;
const latest = () => [...rolls.values()].pop() || null;

module.exports = { offered, offeredFor, start, get, latest, setReleaseFile, setGoDist, setComeBackMs };
