/**
 * =============================================================================
 * ai/chat.js — AI Chat: local engines and cloud models (Phase 20, slice 2)
 * =============================================================================
 * Decided 2026-11-27: local engines AND cloud models; conversations
 * SAVED in Behemoth, per person.
 *
 * TARGETS — what a conversation talks to:
 *   { type: 'engine', engineId, model }   an engine from ai/engines.js. Its
 *       OpenAI-compatible /v1/chat/completions (Ollama, llama.cpp and vLLM
 *       all have it), STREAMED when the engine is on this server; on an
 *       agent's server it answers in one piece (the agent forwards one
 *       request at a time — ai.http).
 *   { type: 'cloud', provider: 'anthropic' | 'openai', model }
 *       anthropic: the official SDK (@anthropic-ai/sdk, pinned), streamed;
 *                  server-side refusal fallbacks on ("default"), effort set
 *                  explicitly; a refusal is shown as one, not as an answer.
 *       openai:    Chat Completions (still supported — the same API the
 *                  local engines speak), streamed.
 *   { type: 'openclaw', model: 'openclaw/default' | 'openclaw/<agentId>' }
 *       OpenClaw (ai/openclaw.js) — ADMINS only (it runs tools): its
 *       OpenAI-compatible /v1/chat/completions on 127.0.0.1, as Behemoth's
 *       trusted identity; streamed. OpenClaw keeps the conversation itself
 *       (one OpenClaw session per Behemoth conversation: the `user` field),
 *       so only the new message is sent. It may use cloud models set up IN
 *       OpenClaw — the app says so.
 *   { type: 'hermes', model: 'hermes-agent' }
 *       Hermes Agent (ai/hermes.js, 20d) — ADMINS only: its OpenAI-compatible
 *       API on 127.0.0.1 with its sealed key; the conversation goes as
 *       history (OpenAI-style).
 *   A cloud conversation LEAVES the servers — the app says so on it.
 *
 * CLOUD KEYS (behemothSettings { _id: 'aiProviders' }): set by admins, SEALED
 * (utils/secretBox), never sent back — only "set by X on Y".
 *
 * CONVERSATIONS (aiChats): { user, title, target, cloud, messages: [{ role,
 * content, at, model?, stop?, error? }], createdAt, updatedAt } — only their
 * owner sees them; deletable; in Behemoth's backups like the rest of its
 * database. The last 40 messages go as context; a message ≤ 32 KB.
 *
 * STREAMING to the browser: send(chatId, text, user, emit, signal) calls
 * emit({ t: 'delta', text }) as words arrive, then { t: 'done', stop } or
 * { t: 'error', message }; routes/ai.js turns those into Server-Sent Events.
 * Closing the browser's request aborts the upstream call. What arrived is
 * saved (marked stopped / failed).
 * =============================================================================
 */

const { ObjectId } = require('mongodb');
const db = require('../config/db');
const secretBox = require('../utils/secretBox');
const engines = require('./engines');
const openclaw = require('./openclaw');
const hermes = require('./hermes');

const httpError = (status, message, code) => Object.assign(new Error(message), { status, code });
const chats = () => db.getClient().db().collection('aiChats');
const settings = () => db.getClient().db().collection('behemothSettings');

const PROVIDERS = {
  anthropic: { label: 'Anthropic (Claude)', defaultModel: 'claude-opus-5-5', keyRe: /^sk-ant-[A-Za-z0-9_-]{20,200}$/ },
  openai: { label: 'OpenAI', defaultModel: null, keyRe: /^sk-[A-Za-z0-9_-]{20,300}$/ },
};
const MAX_CONTEXT = 40;
const MAX_MESSAGE = 32 * 1024;
const MODEL_RE = /^[A-Za-z0-9][\w.:/-]{0,120}$/;

// ---- cloud keys --------------------------------------------------------------------------
async function keyOf(provider) {
  const doc = await settings().findOne({ _id: 'aiProviders' });
  const p = doc?.[provider];
  return p?.key ? secretBox.open(p.key) : null;
}

/** Which providers have a key (never the key). */
async function providers() {
  const doc = (await settings().findOne({ _id: 'aiProviders' })) || {};
  return Object.entries(PROVIDERS).map(([id, p]) => ({ id, label: p.label, set: Boolean(doc[id]?.key), setBy: doc[id]?.setBy || null, setAt: doc[id]?.setAt || null }));
}

async function setKey(provider, key, by) {
  const p = PROVIDERS[provider];
  if (!p) throw httpError(404, 'No such provider.');
  const k = String(key || '').trim();
  if (!p.keyRe.test(k)) throw httpError(400, `That doesn't look like a${provider === 'openai' ? 'n OpenAI' : 'n Anthropic'} API key.`);
  // Check it works before keeping it.
  await listModels(provider, k);
  await settings().updateOne({ _id: 'aiProviders' }, { $set: { [provider]: { key: secretBox.seal(k), setBy: by, setAt: new Date() } } }, { upsert: true });
  modelCache.delete(provider);
  return { ok: true, auditNote: `set the ${p.label} key` };
}

async function removeKey(provider) {
  if (!PROVIDERS[provider]) throw httpError(404, 'No such provider.');
  await settings().updateOne({ _id: 'aiProviders' }, { $unset: { [provider]: '' } });
  modelCache.delete(provider);
  return { ok: true, auditNote: `removed the ${PROVIDERS[provider].label} key` };
}

// ---- the models each provider offers ----------------------------------------------------
const modelCache = new Map(); // provider → { at, models }
// Tests only (never in production): stand-in servers for the two clouds.
const testBase = (name) => (process.env.NODE_ENV !== 'production' && process.env[name]) || null;
const openaiBase = () => testBase('BEHEMOTH_OPENAI_BASE_URL') || 'https://api.openai.com/v1';
const anthropicClient = (apiKey) => {
  const Anthropic = require('@anthropic-ai/sdk').default; // loaded only when Claude is used
  // Everything explicit: the SDK would otherwise also read ANTHROPIC_BASE_URL /
  // ANTHROPIC_AUTH_TOKEN from Behemoth's environment — and could send the
  // stored key somewhere else. Only the stored key, only to Anthropic.
  return new Anthropic({ apiKey, authToken: null, baseURL: testBase('BEHEMOTH_ANTHROPIC_BASE_URL') || 'https://api.anthropic.com', maxRetries: 1 });
};

async function listModels(provider, keyOverride) {
  const key = keyOverride || (await keyOf(provider));
  if (!key) return [];
  if (!keyOverride) {
    const c = modelCache.get(provider);
    if (c && Date.now() - c.at < 3600_000) return c.models;
  }
  let models = [];
  if (provider === 'anthropic') {
    const Anthropic = require('@anthropic-ai/sdk').default;
    try {
      for await (const m of anthropicClient(key).models.list({ limit: 100 }, { timeout: 15_000 })) models.push({ id: m.id, name: m.display_name || m.id });
    } catch (err) {
      if (err instanceof Anthropic.AuthenticationError) throw httpError(400, 'Anthropic refused that key.');
      if (err instanceof Anthropic.APIError) throw httpError(502, `Anthropic answered ${err.status}: ${err.message}`.slice(0, 300));
      throw httpError(502, `Can't reach Anthropic: ${err.message}`);
    }
  } else if (provider === 'openai') {
    const res = await fetch(`${openaiBase()}/models`, { headers: { Authorization: `Bearer ${key}` }, signal: AbortSignal.timeout(15_000) }).catch((err) => {
      throw httpError(502, `Can't reach OpenAI: ${err.message}`);
    });
    if (res.status === 401) throw httpError(400, 'OpenAI refused that key.');
    if (!res.ok) throw httpError(502, `OpenAI answered ${res.status}.`);
    // Chat models only (no embeddings / audio / image / moderation models).
    models = ((await res.json()).data || [])
      .map((m) => m.id)
      .filter((id) => /^(gpt-|o\d|chatgpt-)/.test(id) && !/(embed|audio|tts|transcribe|image|realtime|search|moderation|instruct)/.test(id))
      .sort()
      .map((id) => ({ id, name: id }));
  }
  if (!keyOverride) modelCache.set(provider, { at: Date.now(), models });
  return models;
}

/** Everything a conversation can talk to: running engines' models + cloud models (+ OpenClaw, admins). */
async function targets(user, role) {
  const out = [];
  if (role === 'admin') {
    const oc = await openclaw.status(user).catch(() => null);
    if (oc?.set && oc.answers) out.push({ type: 'openclaw', model: 'openclaw/default', label: 'OpenClaw · its default agent', cloud: false, agent: true, streams: true });
    const hm = await hermes.status(user).catch(() => null);
    if (hm?.set && hm.answers) out.push({ type: 'hermes', model: 'hermes-agent', label: 'Hermes Agent', cloud: false, agent: true, streams: true });
  }
  for (const e of await engines.list(user).catch(() => [])) {
    if (!e.answers) continue;
    const ms = await engines
      .models(e.id)
      .then((r) => r.models)
      .catch(() => []);
    for (const m of ms) out.push({ type: 'engine', engineId: e.id, model: m.id, label: `${e.label} · ${m.id}`, on: e.on, cloud: false, streams: !e.on });
  }
  for (const p of await providers()) {
    if (!p.set) continue;
    const ms = await listModels(p.id).catch(() => []);
    for (const m of ms) out.push({ type: 'cloud', provider: p.id, model: m.id, label: `${p.label} · ${m.name}`, cloud: true, streams: true, recommended: m.id === PROVIDERS[p.id].defaultModel || undefined });
  }
  return out;
}

// ---- conversations -----------------------------------------------------------------------
const oid = (id) => {
  if (!ObjectId.isValid(String(id))) throw httpError(404, 'No such conversation.');
  return new ObjectId(String(id));
};

function cleanTarget(t) {
  if (t?.type === 'engine') {
    if (!ObjectId.isValid(String(t.engineId || ''))) throw httpError(400, 'Pick an engine.');
    if (!MODEL_RE.test(String(t.model || ''))) throw httpError(400, 'Pick a model.');
    return { type: 'engine', engineId: String(t.engineId), model: String(t.model) };
  }
  if (t?.type === 'cloud') {
    if (!PROVIDERS[t.provider]) throw httpError(400, 'Pick a provider.');
    if (!MODEL_RE.test(String(t.model || ''))) throw httpError(400, 'Pick a model.');
    return { type: 'cloud', provider: String(t.provider), model: String(t.model) };
  }
  if (t?.type === 'hermes') return { type: 'hermes', model: 'hermes-agent' };
  if (t?.type === 'openclaw') {
    if (!/^openclaw(\/[A-Za-z0-9][\w-]{0,60})?$/.test(String(t.model || 'openclaw/default'))) throw httpError(400, 'Pick an OpenClaw agent.');
    return { type: 'openclaw', model: String(t.model || 'openclaw/default') };
  }
  throw httpError(400, 'Pick what to talk to.');
}

async function create(b, user, role) {
  const target = cleanTarget(b.target);
  if ((target.type === 'openclaw' || target.type === 'hermes') && role !== 'admin') throw httpError(403, 'Only admins can talk to an agent (it runs tools).', 'ADMIN_ONLY');
  const doc = { user, title: String(b.title || 'New conversation').slice(0, 80), target, cloud: target.type === 'cloud', messages: [], createdAt: new Date(), updatedAt: new Date() };
  const r = await chats().insertOne(doc);
  return { chat: { id: String(r.insertedId), ...doc } };
}

async function list(user) {
  return (await chats().find({ user }, { projection: { messages: 0 } }).sort({ updatedAt: -1 }).limit(200).toArray()).map((c) => ({ id: String(c._id), title: c.title, target: c.target, cloud: c.cloud, updatedAt: c.updatedAt }));
}

async function get(id, user) {
  const c = await chats().findOne({ _id: oid(id), user }); // only its owner
  if (!c) throw httpError(404, 'No such conversation.');
  return { id: String(c._id), title: c.title, target: c.target, cloud: c.cloud, messages: c.messages, createdAt: c.createdAt, updatedAt: c.updatedAt };
}

async function remove(id, user) {
  const r = await chats().deleteOne({ _id: oid(id), user });
  if (!r.deletedCount) throw httpError(404, 'No such conversation.');
  return { ok: true };
}

async function rename(id, title, user) {
  const t = String(title || '').trim().slice(0, 80);
  if (!t) throw httpError(400, 'Give it a title.');
  const r = await chats().updateOne({ _id: oid(id), user }, { $set: { title: t } });
  if (!r.matchedCount) throw httpError(404, 'No such conversation.');
  return { ok: true };
}

// ---- talking -----------------------------------------------------------------------------
/** OpenAI-compatible SSE ("data: {…}\n\n" … "data: [DONE]") → text deltas. */
async function streamChatCompletions(url, headers, body, emit, signal) {
  const res = await fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/json', ...headers }, body: JSON.stringify({ ...body, stream: true }), signal });
  if (!res.ok || !res.body) {
    const text = await res.text().catch(() => '');
    let msg = text.slice(0, 300);
    try {
      msg = JSON.parse(text).error?.message || msg;
    } catch {
      /* plain */
    }
    throw httpError(502, `The model answered ${res.status}: ${msg}`);
  }
  // A server that ignores stream:true answers in one piece (JSON): take that.
  if (/application\/json/.test(res.headers.get('content-type') || '')) {
    const j = await res.json().catch(() => ({}));
    if (j.error) throw httpError(502, `The model: ${String(j.error.message || j.error).slice(0, 400)}`);
    const ch = j.choices?.[0];
    if (ch?.message?.content) emit({ t: 'delta', text: ch.message.content });
    return ch?.finish_reason || 'stop';
  }
  let buf = '';
  let stop = null;
  const dec = new TextDecoder();
  for await (const chunk of res.body) {
    buf += dec.decode(chunk, { stream: true });
    let i;
    while ((i = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, i).trim();
      buf = buf.slice(i + 1);
      if (!line.startsWith('data:')) continue;
      const data = line.slice(5).trim();
      if (data === '[DONE]') return stop || 'stop';
      let j;
      try {
        j = JSON.parse(data);
      } catch {
        continue;
      }
      // An error IN the stream (OpenClaw, vLLM…): { error: { message } } — not an answer.
      if (j.error) throw httpError(502, `The model: ${String(j.error.message || j.error).slice(0, 400)}`);
      const ch = j.choices?.[0];
      const text = ch?.delta?.content;
      if (text) emit({ t: 'delta', text });
      if (ch?.finish_reason) stop = ch.finish_reason;
    }
  }
  return stop || 'stop';
}

/** Claude through the official SDK, streamed. → the stop reason ('refusal' is reported, not answered). */
async function streamAnthropic(key, model, history, emit, signal) {
  const Anthropic = require('@anthropic-ai/sdk').default;
  const client = anthropicClient(key);
  const params = {
    model,
    max_tokens: 64000,
    messages: history.map((m) => ({ role: m.role, content: m.content })),
    // Server-side refusal fallbacks, routed by Anthropic ("default"): a declined
    // turn is re-run on a fallback model inside the same call.
    betas: ['server-side-fallback-2026-07-01'],
    fallbacks: 'default',
  };
  // Effort set explicitly (Claude Opus 5.5's default is medium — say so rather than rely on it).
  if (/^claude-(opus|sonnet|fable|haiku)-5/.test(model)) params.output_config = { effort: 'medium' };
  let stream;
  try {
    stream = client.beta.messages.stream(params, { signal });
    for await (const event of stream) {
      if (event.type === 'content_block_delta' && event.delta.type === 'text_delta') emit({ t: 'delta', text: event.delta.text });
    }
    const final = await stream.finalMessage();
    if (final.stop_reason === 'refusal') {
      const d = final.stop_details;
      emit({ t: 'notice', text: `Claude declined this${d?.category ? ` (${d.category})` : ''}${d?.explanation ? `: ${d.explanation}` : '.'}` });
    }
    return final.stop_reason;
  } catch (err) {
    if (err instanceof Anthropic.APIUserAbortError) throw httpError(499, 'Stopped.', 'STOPPED');
    if (err instanceof Anthropic.AuthenticationError) throw httpError(400, 'Anthropic refused the API key (Cloud tab).');
    if (err instanceof Anthropic.RateLimitError) throw httpError(429, 'Anthropic says: too many requests — try again in a moment.');
    if (err instanceof Anthropic.BadRequestError) throw httpError(400, `Anthropic: ${err.message}`.slice(0, 400));
    if (err instanceof Anthropic.APIError) throw httpError(502, `Anthropic answered ${err.status}: ${err.message}`.slice(0, 400));
    throw err;
  }
}

// Messages per person per minute (one Behemoth process).
const rate = new Map();
function rateOk(user) {
  const now = Date.now();
  const l = (rate.get(user) || []).filter((t) => now - t < 60_000);
  if (l.length >= 30) return false;
  l.push(now);
  rate.set(user, l);
  return true;
}

/**
 * The person's message → the model's answer, streamed through emit().
 * The user message is saved first; the answer (or what arrived of it) after.
 */
async function send(id, text, user, emit, signal, role) {
  const content = String(text || '');
  if (!content.trim()) throw httpError(400, 'Say something.');
  if (Buffer.byteLength(content) > MAX_MESSAGE) throw httpError(413, 'That message is too long (32 KB).');
  if (!rateOk(user)) throw httpError(429, 'Slow down — 30 messages a minute.');
  const c = await chats().findOne({ _id: oid(id), user });
  if (!c) throw httpError(404, 'No such conversation.');
  const userMsg = { role: 'user', content, at: new Date() };
  await chats().updateOne({ _id: c._id }, { $push: { messages: userMsg }, $set: { updatedAt: new Date(), ...(c.messages.length ? {} : { title: content.replace(/\s+/g, ' ').slice(0, 60) }) } });
  const history = [...c.messages.filter((m) => !m.error), userMsg].slice(-MAX_CONTEXT).map((m) => ({ role: m.role, content: m.content }));

  let answer = '';
  const relay = (ev) => {
    if (ev.t === 'delta') answer += ev.text;
    emit(ev);
  };
  let stop = null;
  let error = null;
  const t = c.target;
  try {
    if (t.type === 'engine') {
      const e = await engines.get(t.engineId).catch(() => null);
      if (!e) throw httpError(409, 'That engine was removed — start a new conversation.');
      if (!e.on) {
        const host = process.env.BEHEMOTH_AI_HOST || '127.0.0.1';
        stop = await streamChatCompletions(`http://${host}:${e.port}/v1/chat/completions`, {}, { model: t.model, messages: history }, relay, signal);
      } else {
        // On an agent's server: one request through the agent, the answer in one piece.
        const r = await engines.engineHttp(e, 'POST', '/v1/chat/completions', { model: t.model, messages: history, stream: false }, 600);
        if (r.status >= 400) throw httpError(502, `The engine answered ${r.status}.`);
        const ch = r.body?.choices?.[0];
        relay({ t: 'delta', text: ch?.message?.content || '' });
        stop = ch?.finish_reason || 'stop';
      }
    } else if (t.type === 'openclaw') {
      if (role !== 'admin') throw httpError(403, 'Only admins can talk to OpenClaw (it runs tools).', 'ADMIN_ONLY');
      const a = await openclaw.access();
      if (!a) throw httpError(409, 'OpenClaw was removed — start a new conversation.');
      const host = process.env.BEHEMOTH_AI_HOST || '127.0.0.1';
      const headers = openclaw.proxyHeaders(a.identity, { proto: 'http', host: 'behemoth.internal', client: null });
      // Only the new message: OpenClaw keeps the conversation (its session for this chat id).
      stop = await streamChatCompletions(`http://${host}:${a.port}/v1/chat/completions`, headers, { model: t.model, messages: [{ role: 'user', content }], user: `behemoth-chat-${String(c._id)}` }, relay, signal);
    } else if (t.type === 'hermes') {
      if (role !== 'admin') throw httpError(403, 'Only admins can talk to an agent (it runs tools).', 'ADMIN_ONLY');
      const a = await hermes.access();
      if (!a) throw httpError(409, 'Hermes was removed — start a new conversation.');
      const host = process.env.BEHEMOTH_AI_HOST || '127.0.0.1';
      // Its OpenAI-compatible API (its own key); the conversation goes as history.
      stop = await streamChatCompletions(`http://${host}:${a.apiPort}/v1/chat/completions`, { Authorization: `Bearer ${a.apiKey}` }, { model: 'hermes-agent', messages: history }, relay, signal);
    } else if (t.provider === 'openai') {
      const key = await keyOf('openai');
      if (!key) throw httpError(409, 'No OpenAI key (AI → Cloud).');
      stop = await streamChatCompletions(`${openaiBase()}/chat/completions`, { Authorization: `Bearer ${key}` }, { model: t.model, messages: history }, relay, signal);
    } else {
      const key = await keyOf('anthropic');
      if (!key) throw httpError(409, 'No Anthropic key (AI → Cloud).');
      stop = await streamAnthropic(key, t.model, history, relay, signal);
    }
  } catch (err) {
    if (signal?.aborted || err.code === 'STOPPED' || err.name === 'AbortError') stop = 'stopped';
    else error = err.message || 'The model failed.';
  }
  const msg = { role: 'assistant', content: answer, at: new Date(), model: t.model, stop, ...(error ? { error } : {}) };
  if (answer || error || stop) await chats().updateOne({ _id: c._id }, { $push: { messages: msg }, $set: { updatedAt: new Date() } });
  if (error) emit({ t: 'error', message: error });
  else emit({ t: 'done', stop });
  return msg;
}

module.exports = { PROVIDERS, providers, setKey, removeKey, listModels, targets, create, list, get, remove, rename, send, streamChatCompletions };
