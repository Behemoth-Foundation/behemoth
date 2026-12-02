/**
 * =============================================================================
 * apps/ai/AI.jsx — The AI app (Phase 20)
 * =============================================================================
 * ENGINES (slice 1): local AI engines as Vessels containers, on this server or
 * an agent's (wherever Vessels works):
 *   Ollama     pulls models by name (llama3.2, qwen3:8b…), CPU or NVIDIA GPUs
 *   llama.cpp  one Hugging Face GGUF model it downloads itself, CPU
 *   vLLM       one Hugging Face model, NVIDIA GPU only
 * Each publishes its port on 127.0.0.1 only; Behemoth talks to it there (or
 * through that server's agent). GPUs need the server's / agent's code (Vessels'
 * rules: risky). The server's memory, CPUs and GPUs are shown before you pick.
 * CHAT (slice 2, Chat.jsx): conversations with an engine's model or a cloud
 * model; AGENTS (Agents.jsx): OpenClaw (slice 3) and Hermes Agent (20d), set
 * up / opened through Behemoth; CLOUD (Cloud.jsx): the Anthropic / OpenAI keys (admins).
 * Server: /api/ai (routes/ai.js → ai/engines.js).
 * =============================================================================
 */

import { lazy, Suspense, useState } from 'react';
import { GlassTabBar } from 'glassparency';
import { TAB_BAR_GLASS } from '../../glass.config.js';
import usePoll from '../../lib/usePoll.js';
import { api } from '../../lib/api.js';
import { useApp } from '../../App.jsx';
import GlassButton from '../../components/GlassButton.jsx';
import ConfirmPanel from '../../components/ConfirmPanel.jsx';
import ServerCodeDialog from '../../components/ServerCodeDialog.jsx';
import Icon from '../../components/Icon.jsx';
import s from '../soc/soc.module.css';
import a from './AI.module.css';

const Chat = lazy(() => import('./Chat.jsx'));
const Cloud = lazy(() => import('./Cloud.jsx'));
const Agents = lazy(() => import('./Agents.jsx'));

const gb = (n) => (n ? `${(n / 1024 ** 3).toFixed(n >= 10 * 1024 ** 3 ? 0 : 1)} GB` : '?');

function ServerFacts({ server }) {
  const i = server?.info;
  if (!server) return null;
  if (!server.local && !server.allowed) return <span className={a.meta}>Vessels isn&apos;t allowed on {server.name} yet (Vessels → that server → Allow).</span>;
  if (!i || !i.ok) return <span className={a.meta}>Docker isn&apos;t reachable there{i?.error ? `: ${i.error}` : server.unavailable ? `: ${server.unavailable}` : ''}.</span>;
  return (
    <span className={a.meta}>
      Docker {i.version} · {i.ncpu || '?'} CPUs · {gb(i.memTotal)} memory · {i.gpu ? 'NVIDIA GPU runtime' : 'no NVIDIA GPU'}
    </span>
  );
}

function AddEngine({ kinds, servers, onDone, onCancel }) {
  const usable = servers.filter((x) => x.local ? !x.unavailable : x.allowed);
  const [f, setF] = useState({ kind: 'ollama', on: usable[0]?.id ?? '', port: '', model: '', gpus: false, ctx: '', stretch: false });
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState('');
  const [risky, setRisky] = useState(null);
  const k = kinds[f.kind];
  const server = servers.find((x) => x.id === f.on);
  const body = (code) => ({ kind: f.kind, on: f.on || null, port: Number(f.port) || k.port, model: f.model.trim(), gpus: f.gpus, ...(f.ctx ? { ctx: Number(f.ctx) } : {}), ...(f.stretch ? { stretch: true } : {}), ...(code ? { code } : {}) });
  const submit = async (e) => {
    e.preventDefault();
    setBusy(true);
    setErr('');
    try {
      onDone(await api.post('/ai/engines', body()));
    } catch (e2) {
      if (e2.code === 'NEEDS_CODE' || e2.data?.code === 'NEEDS_CODE') setRisky(e2.data?.risky || [e2.message]);
      else if (!e2.cancelled) setErr(e2.message);
    } finally {
      setBusy(false);
    }
  };
  if (risky)
    return (
      <ServerCodeDialog
        title={`Create ${k.label} with GPUs?`}
        text={`Vessels asks for the code: ${risky.join('; ')}.`}
        agent={server && !server.local ? server.name : null}
        confirmLabel="Create"
        onSubmit={(code) => api.post('/ai/engines', body(code))}
        onDone={onDone}
        onCancel={() => setRisky(null)}
      />
    );
  return (
    <div className={s.dialogWrap} onMouseDown={(e) => e.target === e.currentTarget && !busy && onCancel()}>
      <form className={s.dialog} onSubmit={submit} role="dialog" aria-modal="true" aria-labelledby="ai-add">
        <h3 id="ai-add">Add an engine</h3>
        <label className={s.label}>
          Engine
          <select className={s.input} value={f.kind} onChange={(e) => setF({ ...f, kind: e.target.value, model: '', gpus: false })}>
            {Object.entries(kinds).map(([id, x]) => (
              <option key={id} value={id}>
                {x.label}
              </option>
            ))}
          </select>
        </label>
        <p className={a.meta}>
          {k.hint} <span className={s.mono}>{k.image}</span>
        </p>
        <label className={s.label}>
          Server
          <select className={s.input} value={f.on} onChange={(e) => setF({ ...f, on: e.target.value })}>
            {servers.map((x) => (
              <option key={x.id || 'local'} value={x.id} disabled={x.local ? Boolean(x.unavailable) : !x.allowed}>
                {x.name}
                {x.local ? '' : x.allowed ? '' : ' (Vessels not allowed)'}
              </option>
            ))}
          </select>
          <ServerFacts server={server} />
        </label>
        {k.model === 'hf' && (
          <label className={s.label}>
            Hugging Face model
            <input className={`${s.input} ${s.mono}`} value={f.model} onChange={(e) => setF({ ...f, model: e.target.value })} placeholder={f.kind === 'vllm' ? 'Qwen/Qwen3-8B' : 'ggml-org/gemma-3-1b-it-GGUF'} />
          </label>
        )}
        <label className={s.label}>
          Port (on 127.0.0.1 of that server — never the internet)
          <input className={`${s.input} ${s.mono}`} value={f.port} onChange={(e) => setF({ ...f, port: e.target.value.replace(/\D/g, '') })} placeholder={String(k.port)} />
        </label>
        <label className={s.label}>
          Context size (tokens — empty = the engine&apos;s default)
          <input className={`${s.input} ${s.mono}`} value={f.ctx} onChange={(e) => setF({ ...f, ctx: e.target.value.replace(/\D/g, '') })} placeholder="e.g. 65536 — Hermes Agent needs 64K or more" />
        </label>
        {f.ctx && <p className={a.meta}>A bigger window takes more memory (e.g. 64K on a 2B model ≈ 4–5 GB in all).</p>}
        {f.kind === 'llamacpp' && f.ctx && (
          <label className={s.checkLabel}>
            <input type="checkbox" className={s.check} checked={f.stretch} onChange={(e) => setF({ ...f, stretch: e.target.checked })} />
            Stretch the model&apos;s window 2× (YaRN — for models trained on less, like Qwen3&apos;s 40K)
          </label>
        )}
        {k.gpu === 'optional' && (
          <label className={s.checkLabel}>
            <input type="checkbox" className={s.check} checked={f.gpus} disabled={!server?.info?.gpu} onChange={(e) => setF({ ...f, gpus: e.target.checked })} />
            Use the server&apos;s NVIDIA GPUs {server?.info?.gpu ? '(needs the code)' : '(none there)'}
          </label>
        )}
        {k.gpu === 'required' && !server?.info?.gpu && <p className={s.warnBox}>vLLM needs an NVIDIA GPU, and Docker on {server?.name || 'that server'} has none.</p>}
        {err && <p className={s.warnBox}>{err}</p>}
        <div className={s.row}>
          <span className={s.spacer} />
          <GlassButton variant="ghost" onClick={onCancel} disabled={busy}>
            Cancel
          </GlassButton>
          <GlassButton variant="primary" type="submit" disabled={busy || (k.gpu === 'required' && !server?.info?.gpu)}>
            {busy ? 'Creating… (the image downloads first)' : 'Create'}
          </GlassButton>
        </div>
      </form>
    </div>
  );
}

function Models({ engine, isAdmin }) {
  const { data, error, refresh } = usePoll(engine.answers ? `/ai/engines/${engine.id}/models` : null, 30_000, { paused: !engine.answers });
  const [name, setName] = useState('');
  const [busy, setBusy] = useState('');
  const [err, setErr] = useState('');
  const run = async (key, fn) => {
    setBusy(key);
    setErr('');
    try {
      await fn();
      refresh();
    } catch (e) {
      if (!e.cancelled) setErr(e.message);
    } finally {
      setBusy('');
    }
  };
  if (!engine.answers) return <p className={a.meta}>{engine.state === 'running' ? 'Starting (loading its model)…' : 'Not running.'}</p>;
  return (
    <div className={a.models}>
      {(error || err) && <p className={s.warnBox}>{err || error}</p>}
      {(data?.models || []).map((m) => (
        <div key={m.id} className={a.model}>
          <span className={s.mono}>{m.id}</span>
          <span className={a.meta}>{[m.params, m.quant, m.size ? gb(m.size) : null].filter(Boolean).join(' · ')}</span>
          <span className={s.spacer} />
          {isAdmin && engine.kind === 'ollama' && (
            <GlassButton variant="small" disabled={Boolean(busy)} onClick={() => run(`d${m.id}`, () => api.del(`/ai/engines/${engine.id}/models/${encodeURIComponent(m.id)}`))} aria-label={`Delete ${m.id}`}>
              <Icon name="trash" size={13} />
            </GlassButton>
          )}
        </div>
      ))}
      {data && !data.models.length && <p className={a.meta}>No models yet.</p>}
      {isAdmin && engine.kind === 'ollama' && (
        <form className={s.row} onSubmit={(e) => (e.preventDefault(), name.trim() && run('pull', () => api.post(`/ai/engines/${engine.id}/models`, { name: name.trim() })).then(() => setName('')))}>
          <input className={`${s.input} ${s.mono}`} style={{ maxWidth: 260 }} value={name} onChange={(e) => setName(e.target.value)} placeholder="llama3.2 or qwen3:8b" aria-label="Model to pull" />
          <GlassButton variant="small" type="submit" disabled={Boolean(busy) || !name.trim()}>
            {busy === 'pull' ? 'Pulling… (minutes for a big model)' : 'Pull model'}
          </GlassButton>
        </form>
      )}
    </div>
  );
}

function Engines({ isAdmin }) {
  const { data: k } = usePoll('/ai/kinds', 3600_000);
  const { data: sv, refresh: refreshServers } = usePoll('/ai/servers', 60_000);
  const { data, error, refresh } = usePoll('/ai/engines', 10_000);
  const [adding, setAdding] = useState(false);
  const [removing, setRemoving] = useState(null);
  const [busy, setBusy] = useState('');
  const [err, setErr] = useState('');
  const servers = sv?.servers || [];
  const nameOf = (on) => servers.find((x) => (x.id || null) === (on || null) || x.id === on)?.name || (on ? 'an agent server' : 'This server');
  const go = async (key, fn) => {
    setBusy(key);
    setErr('');
    try {
      await fn();
      refresh();
    } catch (e) {
      if (!e.cancelled) setErr(e.message);
    } finally {
      setBusy('');
    }
  };
  const engines = data?.engines || [];
  return (
    <div className={a.col}>
      <div className={s.row}>
        <p className={a.meta}>Local engines run as containers (Vessels) and answer on 127.0.0.1 only. Their models stay on that server.</p>
        <span className={s.spacer} />
        {isAdmin && (
          <GlassButton variant="primary" onClick={() => (refreshServers(), setAdding(true))} disabled={!k || !servers.length}>
            <Icon name="plus" /> Add engine
          </GlassButton>
        )}
      </div>
      {(error || err) && <p className={s.warnBox}>{err || error}</p>}
      {data && !engines.length && <p className={a.empty}>No engines yet. Add Ollama to start — it runs on any server, with or without a GPU.</p>}
      {engines.map((e) => (
        <section key={e.id} className={a.card}>
          <div className={s.row}>
            <strong>{e.label}</strong>
            <span className={`${s.pill} ${e.answers ? s.pillOk : e.state === 'running' ? '' : s.pillBad}`}>{e.answers ? 'ready' : e.state === 'running' ? 'starting' : e.state}</span>
            <span className={a.meta}>
              {nameOf(e.on)} · 127.0.0.1:{e.port}
              {e.model ? ` · ${e.model}` : ''}
              {e.ctx ? ` · ${Math.round(e.ctx / 1024)}K context${e.stretch ? ' (YaRN)' : ''}` : ''}
              {e.gpus ? ' · GPUs' : ''}
            </span>
            <span className={s.spacer} />
            {isAdmin && (
              <>
                {e.state === 'running' ? (
                  <GlassButton variant="small" disabled={Boolean(busy)} onClick={() => go(`s${e.id}`, () => api.post(`/ai/engines/${e.id}/stop`))}>
                    <Icon name="stop" size={12} /> Stop
                  </GlassButton>
                ) : (
                  <GlassButton variant="small" disabled={Boolean(busy) || e.state === 'missing'} onClick={() => go(`g${e.id}`, () => api.post(`/ai/engines/${e.id}/start`))}>
                    <Icon name="play" size={12} /> Start
                  </GlassButton>
                )}
                <GlassButton variant="small" onClick={() => setRemoving(e)} aria-label={`Remove ${e.label}`}>
                  <Icon name="trash" size={13} />
                </GlassButton>
              </>
            )}
          </div>
          <Models engine={e} isAdmin={isAdmin} />
        </section>
      ))}
      {adding && k && <AddEngine kinds={k.kinds} servers={servers} onCancel={() => setAdding(false)} onDone={() => (setAdding(false), refresh())} />}
      {removing && (
        <ConfirmPanel
          title={`Remove ${removing.label} on ${nameOf(removing.on)}?`}
          text={`Its container goes. Its models stay in the volume ${removing.name} (add the engine again to use them).`}
          busy={busy === 'rm'}
          error={err}
          onCancel={() => (setRemoving(null), setErr(''))}
          actions={[{ label: 'Remove', variant: 'danger', onClick: () => go('rm', () => api.del(`/ai/engines/${removing.id}`)).then(() => setRemoving(null)) }]}
        />
      )}
    </div>
  );
}

export default function AI() {
  const { user } = useApp();
  const isAdmin = user?.role === 'admin';
  const [tab, setTab] = useState(0);
  return (
    <div className={a.wrap}>
      <GlassTabBar glassProps={TAB_BAR_GLASS} className={a.tabs} value={tab} onChange={setTab} role="tablist" aria-label="AI">
        {['Chat', 'Engines', 'AI agents', 'Cloud'].map((t, i) => (
          <button key={t} type="button" role="tab" data-gp-item aria-selected={i === tab} className={a.tab}>
            {t}
          </button>
        ))}
      </GlassTabBar>
      <Suspense fallback={<p className={a.meta}>Loading…</p>}>
        {tab === 0 && <Chat />}
        {tab === 1 && <Engines isAdmin={isAdmin} />}
        {tab === 2 && <Agents isAdmin={isAdmin} />}
        {tab === 3 && <Cloud isAdmin={isAdmin} />}
      </Suspense>
    </div>
  );
}
