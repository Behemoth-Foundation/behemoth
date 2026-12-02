/**
 * =============================================================================
 * routes/ai.js — /api/ai (the AI app — Phase 20)
 * =============================================================================
 * ENGINES (ai/engines.js — Ollama / llama.cpp / vLLM as Vessels containers):
 *   GET    /api/ai/kinds                 the three engines (image, port, hint)
 *   GET    /api/ai/servers               where they can run + memory / CPUs / GPUs
 *   GET    /api/ai/engines               every engine, its state, does it answer
 *   POST   /api/ai/engines { kind, on?, port?, model?, gpus?, code? }   ADMIN + step-up
 *                                        (GPUs → the server / agent code)
 *   POST   /api/ai/engines/:id/start | stop | restart                    ADMIN
 *   DELETE /api/ai/engines/:id           (its models stay in its volume) ADMIN + step-up
 *   GET    /api/ai/engines/:id/models
 *   POST   /api/ai/engines/:id/models { name }   Ollama: pull           ADMIN
 *   DELETE /api/ai/engines/:id/models/:name      Ollama: delete         ADMIN
 * CHAT (ai/chat.js — slice 2): anyone signed in, their own conversations only:
 *   GET    /api/ai/targets              what to talk to (engines' models + cloud models)
 *   GET    /api/ai/chats  ·  POST /api/ai/chats { target }  ·  GET/DELETE /api/ai/chats/:id
 *   PATCH  /api/ai/chats/:id { title }
 *   POST   /api/ai/chats/:id/messages { content } → text/event-stream:
 *          event: delta {text} · notice {text} · done {stop} · error {message}
 *          (closing the request stops the model; what arrived is saved)
 * OPENCLAW (ai/openclaw.js — slice 3; its UI: ai/openclawProxy.js, its own port):
 *   GET    /api/ai/openclaw             set up? running? answering? (+ its public port)
 *   POST   /api/ai/openclaw { port?, engineId?, model?, code }   ADMIN + step-up
 *                                        (always the SERVER code: an AI agent)
 *   POST   /api/ai/openclaw/recreate { code }   new secret + current origins;
 *                                        its volume stays            ADMIN + step-up
 *   POST   /api/ai/openclaw/start | stop | restart                  ADMIN
 *   DELETE /api/ai/openclaw             (its volume stays)          ADMIN + step-up
 * HERMES AGENT (ai/hermes.js — 20d; its UI: ai/hermesProxy.js, its own port):
 *   GET    /api/ai/hermes               set up? running? answering? its model
 *   POST   /api/ai/hermes { port?, apiPort?, engineId?, model?, code }   ADMIN + step-up
 *                                        (always the SERVER code: an AI agent)
 *   POST   /api/ai/hermes/recreate { code }   new secrets; its volume stays  ADMIN + step-up
 *   POST   /api/ai/hermes/model { engineId, model }   a local engine (≥ 64K window)  ADMIN
 *   POST   /api/ai/hermes/start | stop | restart                    ADMIN
 *   DELETE /api/ai/hermes               (its volume stays)          ADMIN + step-up
 * CLOUD KEYS (ADMIN + step-up; sealed, never shown again):
 *   GET /api/ai/providers · PUT /api/ai/providers/:id { key } · DELETE /api/ai/providers/:id
 * Changes are audited (console.ai.changed) — never a message's content or a key.
 * =============================================================================
 */

const express = require('express');
const audit = require('../utils/audit');
const { requireAdmin, requireStepUp } = require('../middleware/auth');
const engines = require('../ai/engines');
const chat = require('../ai/chat');
const openclaw = require('../ai/openclaw');
const hermes = require('../ai/hermes');

const router = express.Router();
const who = (req) => req.session.user.username;
const wrap = (fn) => (req, res, next) =>
  Promise.resolve(fn(req))
    .then((out) => res.json(out))
    .catch((err) => (err.status ? res.status(err.status).json({ error: err.message, code: err.code, ...(err.risky ? { risky: err.risky } : {}) }) : next(err)));
const act = (fn) =>
  wrap(async (req) => {
    try {
      const out = await fn(req);
      audit.event('console.ai.changed', req, { target: req.params.id || req.body?.kind || '', message: out?.auditNote });
      return out;
    } catch (err) {
      if (err.code !== 'NEEDS_CODE') audit.event('console.ai.changed', req, { target: req.params.id || req.body?.kind || '', message: `REFUSED: ${err.message}`.slice(0, 300), severity: 'medium' });
      throw err;
    }
  });

router.get('/kinds', wrap(() => ({ kinds: engines.kinds() })));
router.get('/servers', wrap(async (req) => ({ servers: await engines.servers(who(req)) })));
router.get('/engines', wrap(async (req) => ({ engines: await engines.list(who(req)) })));
router.post('/engines', requireAdmin, requireStepUp, act((req) => engines.create(req.body || {}, who(req))));
for (const verb of ['start', 'stop', 'restart']) router.post(`/engines/:id/${verb}`, requireAdmin, act((req) => engines.action(req.params.id, verb, who(req))));
router.delete('/engines/:id', requireAdmin, requireStepUp, act((req) => engines.remove(req.params.id, who(req))));
router.get('/engines/:id/models', wrap((req) => engines.models(req.params.id)));
router.post('/engines/:id/models', requireAdmin, act((req) => engines.pull(req.params.id, req.body?.name)));
router.delete('/engines/:id/models/:name', requireAdmin, act((req) => engines.deleteModel(req.params.id, req.params.name)));

// ---- chat -------------------------------------------------------------------------------
router.get('/targets', wrap(async (req) => ({ targets: await chat.targets(who(req), req.session.user.role) })));
router.get('/chats', wrap(async (req) => ({ chats: await chat.list(who(req)) })));
router.post('/chats', wrap((req) => chat.create(req.body || {}, who(req), req.session.user.role)));
router.get('/chats/:id', wrap((req) => chat.get(req.params.id, who(req))));
router.patch('/chats/:id', wrap((req) => chat.rename(req.params.id, req.body?.title, who(req))));
router.delete('/chats/:id', wrap((req) => chat.remove(req.params.id, who(req))));
router.post('/chats/:id/messages', async (req, res) => {
  // Server-Sent Events over this POST's response (the browser reads it with fetch).
  const ac = new AbortController();
  let open = false;
  const emit = (ev) => {
    if (!open) {
      res.status(200).set({ 'Content-Type': 'text/event-stream; charset=utf-8', 'Cache-Control': 'no-cache, no-transform', 'X-Accel-Buffering': 'no' });
      res.flushHeaders();
      open = true;
    }
    const { t, ...data } = ev;
    res.write(`event: ${t}\ndata: ${JSON.stringify(data)}\n\n`);
  };
  res.on('close', () => !res.writableFinished && ac.abort()); // the person stopped it / left
  try {
    await chat.send(req.params.id, req.body?.content, who(req), emit, ac.signal, req.session.user.role);
  } catch (err) {
    // Before anything was streamed: a normal JSON error.
    if (!open) return res.status(err.status || 500).json({ error: err.message, code: err.code });
    emit({ t: 'error', message: err.message });
  }
  return res.end();
});

// ---- OpenClaw (ai/openclaw.js — slice 3) ---------------------------------------------------
router.get('/openclaw', wrap(async (req) => ({ openclaw: await openclaw.status(who(req)) })));
router.post('/openclaw', requireAdmin, requireStepUp, act((req) => openclaw.create(req.body || {}, who(req))));
router.post('/openclaw/recreate', requireAdmin, requireStepUp, act((req) => openclaw.recreate(req.body || {}, who(req))));
for (const verb of ['start', 'stop', 'restart']) router.post(`/openclaw/${verb}`, requireAdmin, act((req) => openclaw.action(verb, who(req))));
router.delete('/openclaw', requireAdmin, requireStepUp, act((req) => openclaw.remove(who(req))));

// ---- Hermes Agent (ai/hermes.js — 20d) ---------------------------------------------------
router.get('/hermes', wrap(async (req) => ({ hermes: await hermes.status(who(req)) })));
router.post('/hermes', requireAdmin, requireStepUp, act((req) => hermes.create(req.body || {}, who(req))));
router.post('/hermes/recreate', requireAdmin, requireStepUp, act((req) => hermes.recreate(req.body || {}, who(req))));
router.post('/hermes/model', requireAdmin, act((req) => hermes.setModel(req.body?.engineId, req.body?.model, { waitMs: 60_000 })));
for (const verb of ['start', 'stop', 'restart']) router.post(`/hermes/${verb}`, requireAdmin, act((req) => hermes.action(verb, who(req))));
router.delete('/hermes', requireAdmin, requireStepUp, act((req) => hermes.remove(who(req))));

// ---- cloud keys (admins) -----------------------------------------------------------------
router.get('/providers', wrap(async () => ({ providers: await chat.providers() })));
router.put('/providers/:id', requireAdmin, requireStepUp, act((req) => chat.setKey(req.params.id, req.body?.key, who(req))));
router.delete('/providers/:id', requireAdmin, requireStepUp, act((req) => chat.removeKey(req.params.id)));

module.exports = router;
