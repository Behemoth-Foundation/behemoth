/**
 * =============================================================================
 * routes/agentApi.js — What Behemoth AGENTS call (not browsers)
 * =============================================================================
 * Mounted in app.js BEFORE the session + origin check + JSON parser: agents
 * have no cookies and no Origin, and their signature covers the exact bytes
 * of the body (so it's read raw here). Every route except enrol needs a
 * valid signature (agents/index.js verifyRequest).
 *
 *   POST /api/agent/enroll   one-time token + the agent's public key
 *   POST /api/agent/poll     heartbeat in, commands out (held ≤ 25 s)
 *   POST /api/agent/result   the answer to one command
 *   POST /api/agent/run      a deploy's log lines (→ History)
 *   POST /api/agent/ingest   log lines for the SOC
 *
 * And, public (the installer downloads them — no secrets in them):
 *   GET  /agent/install.sh                 agent/install.sh
 *   GET  /agent/behemoth-agent.tar.gz      the agent/ folder of THIS release
 * =============================================================================
 */

const fs = require('node:fs');
const path = require('node:path');
const { execFile } = require('node:child_process');
const express = require('express');
const config = require('../config/env');
const agents = require('../agents');
const log = require('../utils/logger')('agents');

const api = express.Router();
const AGENT_DIR = path.join(config.installRoot, 'agent');

api.use(express.raw({ type: () => true, limit: '2mb' }));

const handle = (fn) => async (req, res) => {
  const raw = Buffer.isBuffer(req.body) ? req.body.toString('utf8') : '';
  try {
    const agent = await agents.verifyRequest(req, raw);
    let body = {};
    if (raw) {
      try {
        body = JSON.parse(raw);
      } catch {
        return res.status(400).json({ error: 'Bad JSON.' });
      }
    }
    return res.json(await fn(agent, body, req));
  } catch (err) {
    if (err.status) return res.status(err.status).json({ error: err.message, code: err.code });
    log.error(`agent API ${req.path}: ${err.message}`);
    return res.status(500).json({ error: 'Behemoth hit an error.' });
  }
};

api.post('/enroll', async (req, res) => {
  try {
    res.json(await agents.enroll(req, Buffer.isBuffer(req.body) ? req.body.toString('utf8') : ''));
  } catch (err) {
    if (err.status) return res.status(err.status).json({ error: err.message, code: err.code });
    log.error(`agent enrol: ${err.message}`);
    return res.status(500).json({ error: 'Behemoth hit an error.' });
  }
});
api.post('/poll', handle((a, b, req) => agents.poll(a, b, req.ip)));
api.post('/result', handle((a, b) => agents.result(a, b)));
api.post('/run', handle((a, b) => agents.runLog(a, b)));
api.post('/ingest', handle((a, b) => agents.ingest(a, b)));
api.use((_req, res) => res.status(404).json({ error: 'Not found' }));

// ---- the downloads -------------------------------------------------------------
const files = express.Router();
let tarCache = null; // { mtime, buf }

/** The agent folder as a .tar.gz (built once per release, kept in memory). */
function tarball() {
  const mtime = fs.statSync(path.join(AGENT_DIR, 'package.json')).mtimeMs;
  if (tarCache?.mtime === mtime) return Promise.resolve(tarCache.buf);
  return new Promise((resolve, reject) => {
    execFile('tar', ['-czf', '-', '--exclude=node_modules', '--exclude=._*', '-C', path.dirname(AGENT_DIR), 'agent'], { encoding: 'buffer', maxBuffer: 20 * 1024 * 1024, env: { ...process.env, COPYFILE_DISABLE: '1' } }, (err, stdout) => {
      if (err) return reject(err);
      tarCache = { mtime, buf: stdout };
      return resolve(stdout);
    });
  });
}

files.get('/install.sh', (_req, res) => {
  res.type('text/x-shellscript').set('Cache-Control', 'no-store').sendFile(path.join(AGENT_DIR, 'install.sh'));
});
// The SIGNED release (scripts/sign-agent.js): agents check it with the key
// built into them before installing the bundle below (agent/lib/update.js).
files.get('/release.json', (_req, res) => {
  const f = path.join(AGENT_DIR, 'release.json');
  if (!fs.existsSync(f)) return res.status(404).json({ error: 'This Behemoth carries no signed agent release.' });
  return res.type('application/json').set('Cache-Control', 'no-store').sendFile(f);
});
// The Go agent (agent-go/, built by scripts/build-agent-go.sh — the release
// tarball carries the builds): one static binary per platform + its signed
// release.json, and its installer.
const GO_DIST = path.join(config.installRoot, 'agent-go', 'dist');
const GO_TARGETS = new Set(['linux-amd64', 'linux-arm64', 'darwin-amd64', 'darwin-arm64']);
files.get('/go/:target/:file', (req, res) => {
  const { target, file } = req.params;
  if (!GO_TARGETS.has(target) || !['behemoth-agent', 'release.json'].includes(file)) return res.status(404).json({ error: 'Not found' });
  const f = path.join(GO_DIST, target, file);
  if (!fs.existsSync(f)) return res.status(404).json({ error: `This Behemoth carries no Go agent ${file === 'release.json' ? 'release' : 'build'} for ${target}.` });
  return res.type(file === 'release.json' ? 'application/json' : 'application/octet-stream').set('Cache-Control', 'no-store').sendFile(f);
});
files.get('/install-go.sh', (_req, res) => {
  res.type('text/x-shellscript').set('Cache-Control', 'no-store').sendFile(path.join(config.installRoot, 'agent-go', 'install.sh'));
});
files.get('/behemoth-agent.tar.gz', async (_req, res) => {
  try {
    const buf = await tarball();
    res.type('application/gzip').set('Cache-Control', 'no-store').send(buf);
  } catch (err) {
    log.error(`agent tarball: ${err.message}`);
    res.status(500).send('The agent package is not available on this Behemoth.');
  }
});

module.exports = { api, files };
