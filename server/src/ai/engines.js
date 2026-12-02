/**
 * =============================================================================
 * ai/engines.js — Local AI engines as Vessels containers (Phase 20, slice 1)
 * =============================================================================
 * An ENGINE is one container Vessels makes from a pinned image (checked
 * online 2026-11-27, the newest release ≥ 2 weeks old, by digest):
 *   ollama    Ollama          pulls models by name (llama3.2, qwen3:8b…)
 *   llamacpp  llama.cpp       llama-server; a Hugging Face GGUF it downloads
 *                             itself (-hf owner/model[:quant]); CPU image
 *   vllm      vLLM            OpenAI-compatible server; GPU only (NVIDIA)
 * On THIS server (the root Docker helper) or an agent's (its `docker`
 * command) — wherever Vessels works (services/vessels.js). Behemoth in
 * Docker: its host agent.
 *
 * Every engine:
 *   - publishes its port on 127.0.0.1 ONLY — never the internet; Behemoth
 *     reaches it there itself, or through that server's agent (ai.http,
 *     agent-go/ai.go: only ports published by an AI-engine container);
 *   - keeps its models in a named volume bhm-ai-<kind> (removing the engine
 *     keeps them);
 *   - is labelled org.behemoth.ai-engine=<kind>;
 *   - with GPUs (vLLM always; Ollama when asked) is RISKY in Vessels' rules →
 *     the server code (or that agent's code);
 *   - vLLM gets 8 GB of shared memory instead of the host's IPC.
 * One engine of each kind per server.
 *
 *   - on THIS server, joins the network bhm-ai (Phase 20, slice 3), so
 *     OpenClaw reaches it by name: http://bhm-ai-<kind>:<its port>. Engines
 *     made before that aren't on it (network: null) — added again, they are.
 *
 *   - a CONTEXT SIZE (tokens, optional — Hermes Agent needs ≥ 64K):
 *     llama.cpp -c (+ flash attention, 8-bit KV cache; "stretch" = YaRN 2×),
 *     Ollama OLLAMA_CONTEXT_LENGTH, vLLM --max-model-len. More context =
 *     more memory.
 *
 * aiEngines { _id, kind, on: agentId | null, name, port, model, gpus,
 *             network: 'bhm-ai' | null, ctx, stretch, createdBy, createdAt }
 * =============================================================================
 */

const { ObjectId } = require('mongodb');
const db = require('../config/db');
const vessels = require('../services/vessels');

const httpError = (status, message, code) => Object.assign(new Error(message), { status, code });
const col = () => db.getClient().db().collection('aiEngines');

// The Docker network the local engines and OpenClaw share (the Docker helper
// makes it: POST /networks/bhm-ai).
const AI_NETWORK = 'bhm-ai';

const HF_RE = /^[A-Za-z0-9][\w.-]{0,95}\/[A-Za-z0-9][\w.-]{0,95}(:[\w.-]{1,40})?$/;
const OLLAMA_RE = /^[a-z0-9][a-z0-9._/-]{0,100}(:[A-Za-z0-9._-]{1,60})?$/;

const KINDS = {
  ollama: {
    label: 'Ollama',
    image: 'ollama/ollama:0.40.16@sha256:910d0d8107b538fb0894e63163eb195de0cc7aefcbc666dc62d3b18f71124592',
    port: 11434,
    volume: '/root/.ollama',
    env: (m, o) => ['OLLAMA_HOST=0.0.0.0:11434', ...(o.ctx ? [`OLLAMA_CONTEXT_LENGTH=${o.ctx}`] : [])],
    cmd: () => undefined,
    ctx: 'env', // OLLAMA_CONTEXT_LENGTH
    model: 'none', // models are pulled into it afterwards
    gpu: 'optional',
    health: '/api/version',
    hint: 'Pulls models by name afterwards (llama3.2, qwen3:8b…). Runs on CPU, or on NVIDIA GPUs.',
  },
  llamacpp: {
    label: 'llama.cpp',
    image: 'ghcr.io/ggml-org/llama.cpp:server-b12316@sha256:2103d1f4f2e2e223ad80587dcb39fc15a9f912f29ae1fa9fc1193fe8c1aea82f',
    port: 8080,
    volume: '/models',
    env: () => ['LLAMA_CACHE=/models'],
    // The port always given (the default may have changed in a 2026 build).
    // A context size: -c, with flash attention + an 8-bit KV cache (half the
    // memory of the default 16-bit one); "stretch" = YaRN, 2× the window the
    // model was trained with (Qwen3 and others support it).
    cmd: (model, o) => ['--host', '0.0.0.0', '--port', '8080', '-hf', model, ...(o.ctx ? ['-c', String(o.ctx), '-fa', 'on', '-ctk', 'q8_0', '-ctv', 'q8_0'] : []), ...(o.stretch ? ['--rope-scaling', 'yarn', '--rope-scale', '2'] : [])],
    model: 'hf', // a Hugging Face GGUF repo (+ :quant), downloaded on first start
    gpu: 'no', // this is the CPU image
    ctx: 'flag', // -c (+ stretch: YaRN)
    health: '/health',
    hint: 'One GGUF model from Hugging Face (e.g. ggml-org/gemma-3-1b-it-GGUF), downloaded by llama.cpp on first start. CPU.',
  },
  vllm: {
    label: 'vLLM',
    image: 'vllm/vllm-openai:v0.33.0@sha256:d825baf9ce4b1b6bfc5ecc7b79880c7e6748c65a72d697ce3d47607aafa84c6e',
    port: 8000,
    volume: '/root/.cache/huggingface',
    env: () => [],
    cmd: (model, o) => ['--model', model, '--host', '0.0.0.0', '--port', '8000', ...(o.ctx ? ['--max-model-len', String(o.ctx)] : [])],
    model: 'hf', // a Hugging Face model id
    gpu: 'required',
    ctx: 'flag', // --max-model-len
    shmSizeMB: 8192, // instead of --ipc=host (risky)
    health: '/health',
    hint: 'A Hugging Face model id (e.g. Qwen/Qwen3-8B). Needs an NVIDIA GPU.',
  },
};

const oid = (id) => {
  if (!ObjectId.isValid(String(id))) throw httpError(404, 'No such engine.');
  return new ObjectId(String(id));
};

/** The Docker on that server: version, memory, CPUs, GPUs? (Vessels' /status) */
async function serverInfo(on, user) {
  try {
    return await vessels.helper('GET', '/status', { user, on: on || null, timeout: 20_000 });
  } catch (err) {
    return { ok: false, error: err.message };
  }
}

/** The engine's container spec for Vessels (rules.js checks it like any other). */
function specOf(kind, { port, model, gpus, network, ctx = 0, stretch = false }) {
  const k = KINDS[kind];
  const o = { ctx, stretch };
  return {
    name: `bhm-ai-${kind}`,
    image: k.image,
    env: k.env(model, o),
    ...(k.cmd(model, o) ? { cmd: k.cmd(model, o) } : {}),
    ports: [{ host: port, container: k.port, ip: '127.0.0.1' }], // never the internet
    volumes: [{ source: `bhm-ai-${kind}`, target: k.volume }],
    restart: 'unless-stopped',
    ...(network ? { network } : {}),
    labels: { 'org.behemoth.ai-engine': kind },
    ...(k.shmSizeMB ? { shmSizeMB: k.shmSizeMB } : {}),
    ...(gpus ? { gpus: 'all' } : {}),
  };
}

/** Create (and start) an engine. GPUs → risky → the code (NEEDS_CODE with the reasons). */
async function create(b, user) {
  const kind = String(b.kind || '');
  const k = KINDS[kind];
  if (!k) throw httpError(400, 'Pick Ollama, llama.cpp or vLLM.');
  const on = b.on ? String(b.on) : null;
  if (on && !ObjectId.isValid(on)) throw httpError(400, 'Bad server.');
  if (await col().findOne({ kind, on })) throw httpError(409, `There is already a ${k.label} engine on that server.`);
  const port = Math.round(Number(b.port || k.port));
  if (!(port >= 1024 && port <= 65535)) throw httpError(400, 'Port: 1024 to 65535.');
  let model = '';
  if (k.model === 'hf') {
    model = String(b.model || '').trim();
    if (!HF_RE.test(model)) throw httpError(400, `${k.label} needs a Hugging Face model, like owner/model${kind === 'llamacpp' ? '[:quant]' : ''}.`);
    if (kind === 'vllm' && model.includes(':')) throw httpError(400, 'vLLM takes a model id without a ":quant".');
  }
  // The context window (tokens): 0 = the engine's default. Hermes Agent needs ≥ 64K.
  const ctx = b.ctx ? Math.round(Number(b.ctx)) : 0;
  if (ctx && !(ctx >= 2048 && ctx <= 262144)) throw httpError(400, 'Context size: 2048 to 262144 tokens (or empty for the default).');
  const stretch = kind === 'llamacpp' && b.stretch === true;
  const info = await serverInfo(on, user);
  if (!info.ok) throw httpError(409, `Docker isn't reachable on that server: ${info.error || info.unavailable || 'unknown'}`);
  const gpus = k.gpu === 'required' ? true : k.gpu === 'optional' ? b.gpus === true : false;
  if (gpus && !info.gpu) throw httpError(409, `${k.label}${k.gpu === 'required' ? ' needs' : ' was asked to use'} an NVIDIA GPU, and Docker on that server has none (no NVIDIA runtime).`, 'NO_GPU');
  // On THIS server it joins the AI network (bhm-ai), so OpenClaw can reach it
  // by name (ai/openclaw.js). Not on an agent's server: OpenClaw runs here.
  const network = on ? null : (await vessels.helper('POST', `/networks/${AI_NETWORK}`, { user, timeout: 30_000 })).name;
  const spec = specOf(kind, { port, model, gpus, network, ctx, stretch });
  await vessels.helper('POST', '/containers', { json: { spec, code: b.code || undefined }, user, on, timeout: 30 * 60_000 }); // pulls the image first
  const doc = { kind, on, name: spec.name, port, model, gpus, network, ctx, stretch, createdBy: user, createdAt: new Date() };
  const r = await col().insertOne(doc);
  return { engine: { id: String(r.insertedId), ...doc }, auditNote: `created ${k.label}${on ? ` on agent ${on}` : ''} (port ${port}${gpus ? ', GPUs' : ''}${model ? `, ${model}` : ''}${ctx ? `, context ${ctx}${stretch ? ' (YaRN 2×)' : ''}` : ''})` };
}

/** A request to the engine (127.0.0.1:<port> here, or through that server's agent). */
async function engineHttp(e, method, path, body, timeoutSec = 60) {
  if (e.on) {
    const r = await require('../agents').send(e.on, 'ai.http', { port: e.port, method, path, ...(body !== undefined ? { body } : {}), timeoutSec }, { by: 'ai', timeoutMs: (timeoutSec + 15) * 1000 });
    return { status: r.status, body: r.body };
  }
  const host = process.env.BEHEMOTH_AI_HOST || '127.0.0.1'; // tests only
  let res;
  try {
    res = await fetch(`http://${host}:${e.port}${path}`, { method, headers: body !== undefined ? { 'Content-Type': 'application/json' } : {}, body: body !== undefined ? JSON.stringify(body) : undefined, signal: AbortSignal.timeout(timeoutSec * 1000), redirect: 'manual' });
  } catch (err) {
    throw httpError(502, `The engine isn't answering (${err.cause?.code || err.name}).`, 'ENGINE_DOWN');
  }
  const text = await res.text();
  let parsed = text;
  try {
    parsed = JSON.parse(text);
  } catch {
    /* plain text */
  }
  return { status: res.status, body: parsed };
}

/** Every engine + its container's state + whether it answers. */
async function list(user) {
  const engines = await col().find({}).sort({ kind: 1 }).toArray();
  const byServer = new Map();
  const out = [];
  for (const e of engines) {
    const key = e.on || '';
    if (!byServer.has(key)) {
      const cs = await vessels
        .helper('GET', '/containers', { user, on: e.on || null, timeout: 20_000 })
        .then((r) => r.containers)
        .catch((err) => ({ error: err.message }));
      byServer.set(key, cs);
    }
    const cs = byServer.get(key);
    const c = Array.isArray(cs) ? cs.find((x) => x.name === e.name) : null;
    let answers = false;
    if (c?.state === 'running') {
      answers = await engineHttp(e, 'GET', KINDS[e.kind].health, undefined, 5)
        .then((r) => r.status < 400)
        .catch(() => false);
    }
    out.push({ id: String(e._id), kind: e.kind, label: KINDS[e.kind].label, on: e.on, name: e.name, port: e.port, model: e.model, gpus: e.gpus, network: e.network || null, ctx: e.ctx || 0, stretch: Boolean(e.stretch), state: c ? c.state : Array.isArray(cs) ? 'missing' : 'unknown', status: c?.status || (cs?.error ? cs.error : ''), answers, createdBy: e.createdBy, createdAt: e.createdAt });
  }
  return out;
}

async function get(id) {
  const e = await col().findOne({ _id: oid(id) });
  if (!e) throw httpError(404, 'No such engine.');
  return e;
}

async function action(id, act, user) {
  const e = await get(id);
  if (!['start', 'stop', 'restart'].includes(act)) throw httpError(400, 'start, stop or restart.');
  await vessels.helper('POST', `/containers/${e.name}/${act}`, { user, on: e.on, timeout: 60_000 });
  return { ok: true, auditNote: `${act} ${KINDS[e.kind].label}` };
}

/** Remove the container (its models stay in the volume bhm-ai-<kind>). */
async function remove(id, user) {
  const e = await get(id);
  await vessels.helper('DELETE', `/containers/${e.name}`, { user, on: e.on, timeout: 60_000 }).catch((err) => {
    if (err.status !== 404) throw err;
  });
  await col().deleteOne({ _id: e._id });
  return { ok: true, auditNote: `removed ${KINDS[e.kind].label} (models kept in volume ${e.name})` };
}

/** The models an engine has (Ollama: its library; llama.cpp / vLLM: the one it serves). */
async function models(id) {
  const e = await get(id);
  if (e.kind === 'ollama') {
    const r = await engineHttp(e, 'GET', '/api/tags', undefined, 15);
    if (r.status >= 400) throw httpError(502, `Ollama answered ${r.status}.`);
    return { models: (r.body?.models || []).map((m) => ({ id: m.name, size: m.size ?? null, modifiedAt: m.modified_at || null, family: m.details?.family || null, params: m.details?.parameter_size || null, quant: m.details?.quantization_level || null })) };
  }
  const r = await engineHttp(e, 'GET', '/v1/models', undefined, 15);
  if (r.status >= 400) throw httpError(502, `${KINDS[e.kind].label} answered ${r.status} (still loading its model?).`);
  return { models: (r.body?.data || []).map((m) => ({ id: m.id, size: null })) };
}

/** Ollama: pull a model by name (waits — a big model takes minutes). */
async function pull(id, name) {
  const e = await get(id);
  if (e.kind !== 'ollama') throw httpError(400, `${KINDS[e.kind].label} serves the one model it was created with.`);
  const n = String(name || '').trim();
  if (!OLLAMA_RE.test(n)) throw httpError(400, 'A model name like llama3.2 or qwen3:8b.');
  const r = await engineHttp(e, 'POST', '/api/pull', { model: n, stream: false }, 600);
  if (r.status >= 400 || r.body?.error) throw httpError(502, `Ollama: ${r.body?.error || r.status}`);
  return { ok: true, auditNote: `pulled ${n} into Ollama` };
}

async function deleteModel(id, name) {
  const e = await get(id);
  if (e.kind !== 'ollama') throw httpError(400, 'Only Ollama keeps several models.');
  const n = String(name || '');
  if (!OLLAMA_RE.test(n)) throw httpError(400, 'Bad model name.');
  const r = await engineHttp(e, 'DELETE', '/api/delete', { model: n }, 60);
  if (r.status >= 400) throw httpError(502, `Ollama answered ${r.status}.`);
  return { ok: true, auditNote: `deleted ${n} from Ollama` };
}

/** Where engines can run: Vessels' servers + each one's Docker facts (memory, GPUs). */
async function servers(user) {
  const list = await vessels.servers();
  const out = [];
  for (const s of list) {
    if (!s.local && !s.allowed) {
      out.push({ ...s, info: null });
      continue;
    }
    out.push({ ...s, info: s.local && s.unavailable ? null : await serverInfo(s.local ? null : s.id, user) });
  }
  return out;
}

const kinds = () => Object.fromEntries(Object.entries(KINDS).map(([id, k]) => [id, { label: k.label, port: k.port, model: k.model, gpu: k.gpu, hint: k.hint, image: k.image.split('@')[0] }]));

module.exports = { AI_NETWORK, KINDS, kinds, specOf, create, list, get, action, remove, models, pull, deleteModel, servers, engineHttp };
