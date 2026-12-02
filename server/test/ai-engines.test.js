/**
 * =============================================================================
 * test/ai-engines.test.js — AI engines as Vessels containers (Phase 20, slice 1)
 * =============================================================================
 * The Docker helper runs as THIS user against the real Docker (as in
 * vessels-tieins.test.js); Behemoth's ai/engines.js uses it like on a server:
 *   - llama.cpp for real: the pinned image (tag + digest), a tiny GGUF from
 *     Hugging Face (llama-server downloads it), published on 127.0.0.1 ONLY,
 *     labelled, its models in the volume bhm-ai-llamacpp; it answers
 *     /health, lists its model, and answers a chat completion
 *   - one engine per kind per server; vLLM / Ollama-with-GPUs refused on a
 *     server without an NVIDIA runtime (Docker Desktop); a bad model refused
 *   - Ollama's model calls (list / pull / delete) against a stand-in that
 *     answers like Ollama's API (its 2.9 GB image isn't pulled in a test)
 *   - remove → the container goes, the volume (models) stays
 * Needs Docker, internet (the image + model) and the throwaway MongoDB.
 * =============================================================================
 */

const BASE = process.env.TEST_MONGODB_URI || 'mongodb://127.0.0.1:27099';
process.env.BEHEMOTH_MONGODB_URI = `${BASE}/bhm_test_ai_engines`;
process.env.NODE_ENV = 'development';
const SOCK = `/tmp/bhmai-${process.pid}.sock`;
process.env.BEHEMOTH_DOCKER_SOCKET = SOCK;

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const net = require('node:net');
const path = require('node:path');
const { spawn, spawnSync } = require('node:child_process');

const R = path.join(__dirname, '..', '..');
const docker = (...args) => spawnSync('docker', args, { encoding: 'utf8', timeout: 600_000 });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const freePort = () =>
  new Promise((r) => {
    const s = net.createServer().listen(0, '127.0.0.1', () => {
      const p = s.address().port;
      s.close(() => r(p));
    });
  });
const dockerSocket = () => {
  const h = docker('context', 'inspect', '--format', '{{.Endpoints.docker.Host}}').stdout.trim();
  return h.startsWith('unix://') ? h.slice(7) : '/var/run/docker.sock';
};
const TINY = 'ggml-org/tinygemma3-GGUF:Q8_0'; // llama.cpp's own tiny test model

test('AI engines: llama.cpp for real, the refusals, Ollama calls, remove', { timeout: 900_000 }, async (t) => {
  if (docker('info', '--format', '{{.ServerVersion}}').status !== 0) return t.skip('Docker is not running');
  if (process.env.BEHEMOTH_TEST_SKIP_BIG_IMAGES) return t.skip('BEHEMOTH_TEST_SKIP_BIG_IMAGES is set (multi-GB images — CI)');
  const helper = spawn(process.execPath, [`${R}/docker-helper/helper.js`], { env: { ...process.env, DOCKER_HELPER_ALLOW_USER: '1', DOCKER_HELPER_SOCKET: SOCK, DOCKER_HELPER_GID: String(process.getgid()), DOCKER_SOCK: dockerSocket(), OPS_SOCKET: '/nonexistent' }, stdio: 'ignore' });
  t.after(() => {
    helper.kill();
    docker('rm', '-f', 'bhm-ai-llamacpp');
    docker('volume', 'rm', '-f', 'bhm-ai-llamacpp'); // checked to SURVIVE a remove — then cleaned up here
    fs.rmSync(SOCK, { force: true });
  });
  for (let i = 0; i < 40 && !fs.existsSync(SOCK); i++) await sleep(100);
  const db = require(`${R}/server/src/config/db`);
  await db.connect();
  t.after(() => db.getClient().close());
  const dbo = db.getClient().db();
  await dbo.dropDatabase();
  const engines = require(`${R}/server/src/ai/engines`);
  docker('rm', '-f', 'bhm-ai-llamacpp');

  // --- Refusals first (no image needed) ----------------------------------------------
  const vllm = await engines.create({ kind: 'vllm', model: 'Qwen/Qwen3-0.6B' }, 'alice').catch((e) => e);
  assert.equal(vllm.code, 'NO_GPU', vllm.message);
  const ogpu = await engines.create({ kind: 'ollama', gpus: true }, 'alice').catch((e) => e);
  assert.equal(ogpu.code, 'NO_GPU');
  await assert.rejects(engines.create({ kind: 'llamacpp', model: '../../etc/passwd' }, 'alice'), /Hugging Face model/);
  await assert.rejects(engines.create({ kind: 'llamacpp', model: TINY, port: 80 }, 'alice'), /1024 to 65535/);
  await assert.rejects(engines.create({ kind: 'nope' }, 'alice'), /Pick Ollama/);

  // --- llama.cpp for real ------------------------------------------------------------------
  const port = await freePort();
  let made;
  try {
    made = await engines.create({ kind: 'llamacpp', model: TINY, port }, 'alice');
  } catch (err) {
    if (/pull|download|registry|timeout/i.test(err.message)) return t.skip(`couldn't get the image: ${err.message}`);
    throw err;
  }
  assert.equal(made.engine.port, port);
  const insp = JSON.parse(docker('inspect', 'bhm-ai-llamacpp').stdout)[0];
  assert.equal(insp.Config.Labels['org.behemoth.ai-engine'], 'llamacpp');
  assert.equal(insp.Config.Labels['org.behemoth.created-by'], 'vessels');
  assert.deepEqual(insp.HostConfig.PortBindings['8080/tcp'], [{ HostIp: '127.0.0.1', HostPort: String(port) }], '127.0.0.1 only — never the internet');
  assert.ok(insp.Mounts.some((m) => m.Type === 'volume' && m.Name === 'bhm-ai-llamacpp' && m.Destination === '/models'));
  assert.ok(insp.Config.Image.includes('@sha256:2103d1f4'), 'the pinned digest');
  await assert.rejects(engines.create({ kind: 'llamacpp', model: TINY, port: port + 1 }, 'alice'), /already a llama\.cpp engine/);

  // It downloads the tiny model, then answers.
  let list;
  for (let i = 0; i < 120; i += 1) {
    list = await engines.list('alice');
    if (list[0]?.answers) break;
    await sleep(1500);
  }
  if (!list[0]?.answers) return t.skip(`llama.cpp didn't get ready (model download?): ${docker('logs', '--tail', '15', 'bhm-ai-llamacpp').stderr.slice(-600)}`);
  assert.equal(list[0].state, 'running');
  const models = await engines.models(made.engine.id);
  assert.ok(models.models.length >= 1, JSON.stringify(models));
  const chat = await engines.engineHttp(made.engine, 'POST', '/v1/chat/completions', { messages: [{ role: 'user', content: 'Say hi' }], max_tokens: 8 }, 120);
  assert.equal(chat.status, 200, JSON.stringify(chat.body).slice(0, 300));
  assert.ok(chat.body.choices?.[0]?.message, 'a chat answer (slice 2 uses this)');
  await assert.rejects(engines.pull(made.engine.id, 'llama3.2'), /serves the one model/);

  // --- Ollama's model calls, against a stand-in --------------------------------------------
  const pulled = [];
  const fake = http.createServer((req, res) => {
    let b = '';
    req.on('data', (c) => (b += c));
    req.on('end', () => {
      res.setHeader('Content-Type', 'application/json');
      if (req.url === '/api/tags') return res.end(JSON.stringify({ models: pulled.map((n) => ({ name: n, size: 2_000_000_000, details: { parameter_size: '3B', quantization_level: 'Q4_K_M' } })) }));
      if (req.url === '/api/pull') {
        const j = JSON.parse(b);
        assert.equal(j.stream, false);
        pulled.push(j.model);
        return res.end(JSON.stringify({ status: 'success' }));
      }
      if (req.url === '/api/delete' && req.method === 'DELETE') {
        pulled.splice(pulled.indexOf(JSON.parse(b).model), 1);
        return res.end('{}');
      }
      res.statusCode = 404;
      return res.end('{}');
    });
  });
  await new Promise((r) => fake.listen(0, '127.0.0.1', r));
  t.after(() => fake.close());
  const o = await dbo.collection('aiEngines').insertOne({ kind: 'ollama', on: null, name: 'bhm-ai-ollama', port: fake.address().port, model: '', gpus: false });
  const oid = String(o.insertedId);
  await engines.pull(oid, 'llama3.2:3b');
  assert.deepEqual((await engines.models(oid)).models.map((m) => [m.id, m.params, m.quant]), [['llama3.2:3b', '3B', 'Q4_K_M']]);
  await assert.rejects(engines.pull(oid, 'bad name; rm -rf'), /model name/);
  await engines.deleteModel(oid, 'llama3.2:3b');
  assert.deepEqual((await engines.models(oid)).models, []);
  await dbo.collection('aiEngines').deleteOne({ _id: o.insertedId });

  // --- Remove: the container goes, its models stay -----------------------------------------
  await engines.remove(made.engine.id, 'alice');
  // (a forced removal can take Docker a moment to finish)
  let gone = false;
  for (let i = 0; i < 30 && !gone; i += 1) {
    gone = docker('inspect', '--format', '{{.State.Status}}', 'bhm-ai-llamacpp').status !== 0;
    if (!gone) await sleep(500);
  }
  assert.ok(gone, `the container is gone (${docker('inspect', '--format', '{{.State.Status}}', 'bhm-ai-llamacpp').stdout.trim()})`);
  assert.equal(await dbo.collection('aiEngines').countDocuments({}), 0);
  assert.equal(docker('volume', 'inspect', 'bhm-ai-llamacpp').status, 0, 'its models (the volume) stay');
});
