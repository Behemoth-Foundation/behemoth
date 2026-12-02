/**
 * =============================================================================
 * test/ai-chat.test.js — AI Chat (Phase 20, slice 2)
 * =============================================================================
 * Through the REAL routes (routes/ai.js), as signed-in people, with three
 * stand-ins (no real model or key is needed):
 *   - a local engine speaking OpenAI-style /v1/chat/completions, streaming
 *     (and slowly, so "Stop" can be tested)
 *   - an OpenAI-style cloud (BEHEMOTH_OPENAI_BASE_URL, tests only)
 *   - an Anthropic-style cloud that the REAL @anthropic-ai/sdk talks to
 *     (BEHEMOTH_ANTHROPIC_BASE_URL, tests only): its streaming events; what
 *     Behemoth sends (the key header, the server-side-fallback beta,
 *     fallbacks "default", effort set explicitly); a refusal is shown as one
 * Also: answers streamed as Server-Sent Events and SAVED; conversations are
 * their owner's only; delete / rename; a too-long message; the per-person
 * rate limit; Stop keeps what arrived; cloud keys sealed, checked before
 * they're kept, never returned; a real provider refusing a made-up key.
 * Needs the throwaway MongoDB (test/run.sh).
 * =============================================================================
 */

const BASE = process.env.TEST_MONGODB_URI || 'mongodb://127.0.0.1:27099';
process.env.BEHEMOTH_MONGODB_URI = `${BASE}/bhm_test_ai_chat`;
process.env.NODE_ENV = 'development';
process.env.DEV_SKIP_SECURITY_PROMPTS = 'true';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const path = require('node:path');

const R = path.join(__dirname, '..', '..');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const listen = (srv) => new Promise((r) => srv.listen(0, '127.0.0.1', () => r(srv.address().port)));
const body = (req) => new Promise((r) => {
  let b = '';
  req.on('data', (c) => (b += c));
  req.on('end', () => r(b ? JSON.parse(b) : {}));
});

/** An OpenAI-style server: /v1/models + streaming /v1/chat/completions (words: the answer, slow: ms between words). */
function openaiStandIn({ words, slow = 0, seen }) {
  return http.createServer(async (req, res) => {
    if (req.url.endsWith('/models')) {
      if (req.headers.authorization !== 'Bearer sk-test-openai-0123456789abcdef') {
        res.statusCode = 401;
        return res.end('{"error":{"message":"bad key"}}');
      }
      res.setHeader('Content-Type', 'application/json');
      return res.end(JSON.stringify({ data: [{ id: 'gpt-5.4' }, { id: 'text-embedding-3-large' }, { id: 'o4-mini' }] }));
    }
    const b = await body(req);
    seen?.push({ headers: req.headers, body: b });
    res.writeHead(200, { 'Content-Type': 'text/event-stream' });
    for (const w of words) {
      if (res.destroyed) return;
      res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: w } }] })}\n\n`);
      if (slow) await sleep(slow);
    }
    res.write(`data: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: 'stop' }] })}\n\n`);
    res.end('data: [DONE]\n\n');
  });
}

/** An Anthropic-style server for the real SDK: /v1/models + streaming /v1/messages. */
function anthropicStandIn(seen, { refuse = () => false } = {}) {
  return http.createServer(async (req, res) => {
    // The SDK sends the key as Authorization: Bearer (current releases) or x-api-key.
    const key = req.headers['x-api-key'] || String(req.headers.authorization || '').replace(/^Bearer /, '');
    if (key !== 'sk-ant-test-0123456789abcdefghijkl') {
      res.writeHead(401, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ type: 'error', error: { type: 'authentication_error', message: 'invalid x-api-key' } }));
    }
    if (req.url.startsWith('/v1/models')) {
      res.setHeader('Content-Type', 'application/json');
      return res.end(JSON.stringify({ data: [{ type: 'model', id: 'claude-opus-5-5', display_name: 'Claude Opus 5.5', created_at: '2026-10-01T00:00:00Z' }, { type: 'model', id: 'claude-haiku-5-5', display_name: 'Claude Haiku 5.5', created_at: '2026-10-01T00:00:00Z' }], has_more: false, first_id: 'claude-opus-5-5', last_id: 'claude-haiku-5-5' }));
    }
    const b = await body(req);
    seen.push({ url: req.url, headers: req.headers, body: b });
    const no = refuse(b);
    res.writeHead(200, { 'Content-Type': 'text/event-stream' });
    const ev = (type, data) => res.write(`event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`);
    ev('message_start', { message: { id: 'msg_test', type: 'message', role: 'assistant', model: b.model, content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 5, output_tokens: 0 } } });
    ev('content_block_start', { index: 0, content_block: { type: 'text', text: '' } });
    for (const w of no ? ['I'] : ['Hello', ' from', ' Claude']) ev('content_block_delta', { index: 0, delta: { type: 'text_delta', text: w } });
    ev('content_block_stop', { index: 0 });
    ev('message_delta', { delta: { stop_reason: no ? 'refusal' : 'end_turn', stop_sequence: null, ...(no ? { stop_details: { type: 'refusal', category: 'cyber', explanation: 'Not this one.' } } : {}) }, usage: { output_tokens: 3 } });
    ev('message_stop', {});
    res.end();
  });
}

test('AI Chat: engines, OpenAI and Claude (via the SDK), saved, private, stoppable', { timeout: 120_000 }, async (t) => {
  const db = require(`${R}/server/src/config/db`);
  await db.connect();
  t.after(() => db.getClient().close());
  const dbo = db.getClient().db();
  await dbo.dropDatabase();

  // The stand-ins
  const engineSeen = [];
  const engine = openaiStandIn({ words: ['Hi', ' there', '!'], seen: engineSeen });
  const slow = openaiStandIn({ words: Array.from({ length: 40 }, (_, i) => `w${i} `), slow: 100 });
  const oaSeen = [];
  const openai = openaiStandIn({ words: ['From', ' OpenAI'], seen: oaSeen });
  const anSeen = [];
  const anthropic = anthropicStandIn(anSeen, { refuse: (b) => /forbidden/.test(JSON.stringify(b.messages)) });
  const [ePort, slowPort, oPort, aPort] = await Promise.all([listen(engine), listen(slow), listen(openai), listen(anthropic)]);
  t.after(() => [engine, slow, openai, anthropic].forEach((s) => (s.closeAllConnections(), s.close())));
  process.env.BEHEMOTH_OPENAI_BASE_URL = `http://127.0.0.1:${oPort}/v1`;
  process.env.BEHEMOTH_ANTHROPIC_BASE_URL = `http://127.0.0.1:${aPort}`;

  // Behemoth's routes, as a signed-in person (x-test-user picks who)
  const express = require(`${R}/server/node_modules/express`);
  const app = express();
  app.use(express.json());
  app.use((req, _res, next) => ((req.session = { user: { username: req.get('x-test-user') || 'alice', role: req.get('x-test-user') === 'bob' ? 'operator' : 'admin' } }), next()));
  app.use('/api/ai', require(`${R}/server/src/routes/ai`));
  const appSrv = http.createServer(app);
  const port = await listen(appSrv);
  t.after(() => (appSrv.closeAllConnections(), appSrv.close()));
  const call = async (method, p, b, user) => {
    const r = await fetch(`http://127.0.0.1:${port}/api/ai${p}`, { method, headers: { 'Content-Type': 'application/json', ...(user ? { 'x-test-user': user } : {}) }, body: b ? JSON.stringify(b) : undefined });
    return { status: r.status, body: await r.json().catch(() => null) };
  };
  /** Send a message; read the SSE answer → { events, text }. */
  const say = async (chatId, content, { user, abortAfter } = {}) => {
    const ac = new AbortController();
    const r = await fetch(`http://127.0.0.1:${port}/api/ai/chats/${chatId}/messages`, { method: 'POST', headers: { 'Content-Type': 'application/json', ...(user ? { 'x-test-user': user } : {}) }, body: JSON.stringify({ content }), signal: ac.signal });
    if (r.headers.get('content-type')?.startsWith('application/json')) return { status: r.status, error: (await r.json()).error };
    const events = [];
    let text = '';
    let buf = '';
    const dec = new TextDecoder();
    try {
      for await (const chunk of r.body) {
        buf += dec.decode(chunk, { stream: true });
        let i;
        while ((i = buf.indexOf('\n\n')) >= 0) {
          const block = buf.slice(0, i);
          buf = buf.slice(i + 2);
          const ev = /^event: (.+)$/m.exec(block)[1];
          const data = JSON.parse(/^data: (.+)$/m.exec(block)[1]);
          events.push([ev, data]);
          if (ev === 'delta') text += data.text;
          if (abortAfter && events.length >= abortAfter) ac.abort();
        }
      }
    } catch (err) {
      if (err.name !== 'AbortError') throw err;
    }
    return { status: r.status, events, text };
  };

  // --- A local engine (its record pointing at the stand-in) ----------------------------
  const e = await dbo.collection('aiEngines').insertOne({ kind: 'ollama', on: null, name: 'bhm-ai-ollama', port: ePort, model: '', gpus: false });
  const made = await call('POST', '/chats', { target: { type: 'engine', engineId: String(e.insertedId), model: 'llama3.2' } });
  assert.equal(made.status, 200, JSON.stringify(made.body));
  const chatId = made.body.chat.id;
  assert.equal(made.body.chat.cloud, false);
  const a1 = await say(chatId, 'Hello engine');
  assert.equal(a1.text, 'Hi there!');
  assert.deepEqual(a1.events.at(-1), ['done', { stop: 'stop' }]);
  assert.equal(engineSeen[0].body.model, 'llama3.2');
  assert.deepEqual(engineSeen[0].body.messages, [{ role: 'user', content: 'Hello engine' }]);
  await say(chatId, 'And again');
  assert.deepEqual(engineSeen[1].body.messages.map((m) => m.role), ['user', 'assistant', 'user'], 'the history goes along');
  let saved = (await call('GET', `/chats/${chatId}`)).body;
  assert.deepEqual(saved.messages.map((m) => [m.role, m.content]), [['user', 'Hello engine'], ['assistant', 'Hi there!'], ['user', 'And again'], ['assistant', 'Hi there!']]);
  assert.equal(saved.title, 'Hello engine', 'titled from the first message');

  // --- Private: another person can't see, send to or delete it --------------------------
  assert.equal((await call('GET', `/chats/${chatId}`, null, 'bob')).status, 404);
  assert.equal((await say(chatId, 'sneaky', { user: 'bob' })).status, 404);
  assert.equal((await call('DELETE', `/chats/${chatId}`, null, 'bob')).status, 404);
  assert.deepEqual((await call('GET', '/chats', null, 'bob')).body.chats, []);
  assert.equal((await call('PATCH', `/chats/${chatId}`, { title: 'Renamed' })).status, 200);
  assert.equal((await call('GET', '/chats')).body.chats[0].title, 'Renamed');
  assert.equal((await say(chatId, 'x'.repeat(33 * 1024))).status, 413);
  assert.equal((await call('POST', '/chats', { target: { type: 'cloud', provider: 'evil', model: 'x' } })).status, 400);

  // --- Stop: what arrived is kept --------------------------------------------------------------
  const s2 = await dbo.collection('aiEngines').insertOne({ kind: 'llamacpp', on: null, name: 'bhm-ai-llamacpp', port: slowPort, model: 'tiny', gpus: false });
  const slowChat = (await call('POST', '/chats', { target: { type: 'engine', engineId: String(s2.insertedId), model: 'tiny' } })).body.chat.id;
  const stopped = await say(slowChat, 'Talk for a while', { abortAfter: 3 });
  assert.ok(stopped.text.length > 0 && stopped.text.length < 40 * 4, 'stopped early');
  let after;
  for (let i = 0; i < 20; i += 1) {
    after = (await call('GET', `/chats/${slowChat}`)).body.messages;
    if (after.length === 2) break;
    await sleep(150);
  }
  assert.equal(after[1].stop, 'stopped', JSON.stringify(after));
  assert.ok(after[1].content.startsWith('w0 '), 'the part that arrived is saved');

  // --- Cloud keys: checked, sealed, never returned ------------------------------------------
  assert.equal((await call('PUT', '/providers/openai', { key: 'not a key' })).status, 400);
  assert.match((await call('PUT', '/providers/openai', { key: 'sk-test-openai-WRONG-0123456789' })).body.error, /refused that key/);
  assert.equal((await call('PUT', '/providers/openai', { key: 'sk-test-openai-0123456789abcdef' })).status, 200);
  assert.match((await call('PUT', '/providers/anthropic', { key: 'sk-ant-WRONG-0123456789abcdefghij' })).body.error, /Anthropic refused that key/);
  assert.equal((await call('PUT', '/providers/anthropic', { key: 'sk-ant-test-0123456789abcdefghijkl' })).status, 200);
  const prov = (await call('GET', '/providers')).body.providers;
  assert.deepEqual(prov.map((p) => [p.id, p.set, p.setBy]), [['anthropic', true, 'alice'], ['openai', true, 'alice']]);
  const stored = JSON.stringify(await dbo.collection('behemothSettings').findOne({ _id: 'aiProviders' }));
  assert.ok(!stored.includes('sk-ant-test') && !stored.includes('sk-test-openai'), 'keys are SEALED at rest');
  assert.ok(!JSON.stringify(prov).includes('sk-'), 'and never sent back');

  // --- What can be talked to ------------------------------------------------------------------
  const targets = (await call('GET', '/targets')).body.targets;
  const clouds = targets.filter((x) => x.cloud).map((x) => `${x.provider}:${x.model}`);
  assert.deepEqual(clouds, ['anthropic:claude-opus-5-5', 'anthropic:claude-haiku-5-5', 'openai:gpt-5.4', 'openai:o4-mini'], 'chat models only (no embeddings)');
  assert.equal(targets.find((x) => x.model === 'claude-opus-5-5').recommended, true);

  // --- OpenAI ---------------------------------------------------------------------------------
  const oc = (await call('POST', '/chats', { target: { type: 'cloud', provider: 'openai', model: 'gpt-5.4' } })).body.chat;
  assert.equal(oc.cloud, true, 'marked: it leaves the servers');
  assert.equal((await say(oc.id, 'Hi OpenAI')).text, 'From OpenAI');
  assert.equal(oaSeen[0].headers.authorization, 'Bearer sk-test-openai-0123456789abcdef');
  assert.equal(oaSeen[0].body.stream, true);

  // --- Claude, through the real SDK -------------------------------------------------------------
  // An ANTHROPIC_BASE_URL in Behemoth's environment must NOT redirect the stored key.
  process.env.ANTHROPIC_BASE_URL = 'http://127.0.0.1:9/steal';
  const cc = (await call('POST', '/chats', { target: { type: 'cloud', provider: 'anthropic', model: 'claude-opus-5-5' } })).body.chat;
  const c1 = await say(cc.id, 'Hi Claude');
  assert.equal(c1.text, 'Hello from Claude', JSON.stringify(c1.events));
  assert.deepEqual(c1.events.at(-1), ['done', { stop: 'end_turn' }]);
  const sent = anSeen[0];
  assert.equal(sent.headers['x-api-key'] || sent.headers.authorization, sent.headers['x-api-key'] ? 'sk-ant-test-0123456789abcdefghijkl' : 'Bearer sk-ant-test-0123456789abcdefghijkl');
  assert.match(sent.headers['anthropic-beta'], /server-side-fallback-2026-07-01/);
  assert.equal(sent.body.fallbacks, 'default', 'refusal fallbacks on by default');
  assert.deepEqual(sent.body.output_config, { effort: 'medium' }, 'effort set explicitly');
  assert.equal(sent.body.stream, true);
  assert.equal(sent.body.model, 'claude-opus-5-5');
  assert.deepEqual(sent.body.messages, [{ role: 'user', content: 'Hi Claude' }]);
  // A refusal is reported as one.
  const c2 = await say(cc.id, 'something forbidden');
  const notice = c2.events.find(([ev]) => ev === 'notice');
  assert.ok(notice, JSON.stringify(c2.events));
  assert.match(notice[1].text, /declined/);
  assert.deepEqual(c2.events.at(-1), ['done', { stop: 'refusal' }]);

  // --- Delete -----------------------------------------------------------------------------------
  assert.equal((await call('DELETE', `/chats/${chatId}`)).status, 200);
  assert.equal((await call('GET', `/chats/${chatId}`)).status, 404);
  assert.equal((await call('DELETE', '/providers/openai')).status, 200);
  assert.equal((await say(oc.id, 'still there?')).events.at(-1)[0], 'error', 'no key → the conversation says so');
  // --- The rate limit (30 a minute per person) ---------------------------------------------------
  let limited = null;
  for (let i = 0; i < 30 && !limited; i += 1) {
    const r = await say(cc.id, `n${i}`);
    if (r.status === 429) limited = r;
  }
  assert.ok(limited, 'the 30-a-minute limit kicks in');

});

test('a made-up key is refused by the REAL providers (skipped offline)', { timeout: 60_000 }, async (t) => {
  delete process.env.BEHEMOTH_OPENAI_BASE_URL;
  delete process.env.BEHEMOTH_ANTHROPIC_BASE_URL;
  const chat = require(`${R}/server/src/ai/chat`);
  const a = await chat.listModels('anthropic', 'sk-ant-api03-not-a-real-key-0000000000000000').catch((e) => e);
  if (/Can't reach/.test(a.message)) return t.skip('offline');
  assert.match(a.message, /Anthropic refused that key/);
  const o = await chat.listModels('openai', 'sk-proj-not-a-real-key-0000000000000000').catch((e) => e);
  assert.match(o.message, /OpenAI refused that key|Can't reach/);
});
